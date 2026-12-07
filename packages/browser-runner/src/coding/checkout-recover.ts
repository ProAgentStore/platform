import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { InspectError } from "./inspect.js";
import { fastForwardRepo } from "./repo-write.js";

/**
 * Recover an ABANDONED checkout that is blocking the queue (#1755) — preserve first, verify, then fast-forward.
 *
 * This is maintenance, not delivery: nothing is committed, pushed, merged or deleted. The leftover work is set
 * aside on a LOCAL ref (`refs/pags/recovered/<stamp>`; never pushed anywhere) and `git stash list` keeps it too.
 * The checkout is touched only when every one of these holds, and anything else is a named stop that changes
 * nothing:
 *
 *   * no merge / rebase / cherry-pick / revert is in progress and nothing is conflicted;
 *   * HEAD is on a branch with a known upstream and carries NO commit the upstream lacks (an unpublished commit
 *     is somebody's work — never touched, never published here);
 *   * every changed path is ATTRIBUTABLE: its mtime (or, for a deletion, its nearest existing parent's) falls
 *     inside a window in which a run of this repo was working (`windows`, from the cloud's run ledger), and none is
 *     newer than `quietMs` — a path nobody can account for, or one still being written, is not abandoned;
 *   * the state is the one the cloud looked at (`expect`: the HEAD and a digest of the changed paths' content) —
 *     re-checked here, immediately before the stash, so a change made between the look and the act is `changed`.
 *
 * After the stash each path's saved blob is compared with the blob read before it; a mismatch is `uncertain` —
 * the work is on the ref, the receipt says so, and the cloud does not count it as recovered.
 */

export type RecoverOutcome = "preserved" | "nothing" | "unsafe" | "changed" | "uncertain" | "failed";

export interface RecoverWindow {
	from: number;
	to: number;
}

export interface RecoverInput {
	label: string;
	branch?: string;
	/** Windows (epoch ms) in which a run of this repo was working. */
	windows: RecoverWindow[];
	/** The state the cloud inspected; the act refuses if the checkout is no longer in it. */
	expect?: { head: string | null; digest: string | null };
	/** Report what would be done and change nothing. */
	inspectOnly?: boolean;
	now?: number;
	/** Path-age margin for clock/edit slack, ms. */
	slackMs?: number;
	/** A path written more recently than this is "still being written", ms. */
	quietMs?: number;
}

export interface RecoverResult {
	ok: boolean;
	outcome: RecoverOutcome;
	reason?: string;
	files: number;
	head: string | null;
	digest: string | null;
	backup: { kind: "local-ref"; ref: string; commit: string } | null;
	verified?: { paths: number };
	clean: boolean;
	pulled: { changed: boolean; from: string | null; to: string | null; commits: number | null; refused?: string; error?: string } | null;
	reconciled?: boolean;
}

const LABEL = /^[A-Za-z0-9 ._:#/@-]{1,80}$/;
const MAX_PATHS = 500;
const MAX_HASH_BYTES = 64 * 1024 * 1024;

function git(workDir: string, argv: string[], input?: string): string {
	return execFileSync("git", argv, { cwd: workDir, encoding: "utf-8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
}
/** A line cut to a length, with the cut shown. */
const clipLine = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tryGit = (workDir: string, argv: string[]): string | null => {
	try {
		return git(workDir, argv);
	} catch {
		return null;
	}
};

interface Entry {
	code: string;
	path: string;
}

function entries(workDir: string): Entry[] {
	const raw = git(workDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	const parts = raw.split("\0").filter(Boolean);
	const out: Entry[] = [];
	for (let i = 0; i < parts.length; i++) {
		const code = `${parts[i][0]}${parts[i][1]}`;
		out.push({ code, path: parts[i].slice(3) });
		if (code[0] === "R" || code[0] === "C") i++; // the rename's origin path follows
	}
	return out;
}

/** The blob id a path's current content has (what a stash would save), or null for a deletion. `"?"` when it cannot be read. */
function blobOf(workDir: string, path: string): string | null | "?" {
	const full = join(workDir, path);
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(full);
	} catch {
		return null;
	}
	try {
		if (st.isSymbolicLink()) return git(workDir, ["hash-object", "--stdin"], readlinkSync(full)).trim();
		if (!st.isFile() || st.size > MAX_HASH_BYTES) return "?";
		return git(workDir, ["hash-object", "--", path]).trim();
	} catch {
		return "?";
	}
}

function digestOf(es: Entry[], blobs: Map<string, string | null | "?">): string {
	const h = createHash("sha256");
	for (const e of [...es].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${e.code}\0${e.path}\0${blobs.get(e.path) ?? "-"}\n`);
	return h.digest("hex");
}

/** The last time anything in a path (or, for a deletion, its nearest existing parent) was written, ms. */
function writtenAt(workDir: string, path: string): number | null {
	let p = join(workDir, path);
	for (let i = 0; i < 40; i++) {
		try {
			return lstatSync(p).mtimeMs;
		} catch {
			const up = dirname(p);
			if (up === p || up.length < workDir.length) return null;
			p = up;
		}
	}
	return null;
}

function inProgress(workDir: string): string | null {
	const gd = (tryGit(workDir, ["rev-parse", "--git-dir"]) ?? ".git").trim();
	const base = gd.startsWith("/") || /^[A-Za-z]:/.test(gd) ? gd : join(workDir, gd);
	for (const f of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"]) if (existsSync(join(base, f))) return f.replace(/_HEAD$/, "").replace(/-.*$/, "").toLowerCase();
	return null;
}

/** Look at the checkout and, unless `inspectOnly`, preserve its abandoned leftovers and fast-forward it. Never pushes. */
export function recoverCheckout(workDir: string, input: RecoverInput): RecoverResult {
	if (!LABEL.test(input.label)) throw new InspectError("unusable label: use 1-80 letters, digits, spaces and . _ : # / @ -");
	if (!existsSync(join(workDir, ".git"))) throw new InspectError(`not a git checkout: ${workDir}`);
	const now = input.now ?? Date.now();
	const slack = input.slackMs ?? 2_000;
	const quiet = input.quietMs ?? 60_000;
	const head = (tryGit(workDir, ["rev-parse", "HEAD"]) ?? "").trim() || null;
	const base: RecoverResult = { ok: false, outcome: "unsafe", files: 0, head, digest: null, backup: null, clean: false, pulled: null };
	const stop = (outcome: RecoverOutcome, reason: string, extra: Partial<RecoverResult> = {}): RecoverResult => ({ ...base, ...extra, outcome, reason });

	// A retry of a recovery that already landed answers with its receipt and changes nothing (#1514's rule, for this verb).
	const prior = (tryGit(workDir, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(subject)", "refs/pags/recovered/"]) ?? "").split("\n").filter(Boolean).map((l) => l.split("\t")).find((p) => (p[2] ?? "").endsWith(` ${input.label}`));
	if (prior) return { ...base, ok: true, outcome: "preserved", reconciled: true, backup: { kind: "local-ref", ref: prior[0], commit: prior[1] }, clean: entries(workDir).length === 0, reason: "this recovery was already done; its record was returned and nothing was stashed again" };

	let es: Entry[];
	try {
		es = entries(workDir);
	} catch (e) {
		return stop("failed", `the checkout could not be read: ${clipLine(String((e as Error).message), 120)}`);
	}
	if (es.length === 0) return stop("nothing", "the checkout has no local changes", { ok: true, clean: true });
	base.files = es.length;
	const op = inProgress(workDir);
	if (op) return stop("unsafe", `a ${op} is in progress in this checkout — that is a person's unfinished work`);
	if (es.some((e) => /U|^AA$|^DD$/.test(e.code))) return stop("unsafe", "the checkout has conflicted files");
	if (es.length > MAX_PATHS) return stop("unsafe", `${es.length} changed paths is more than an abandoned run leaves (limit ${MAX_PATHS})`);
	const branch = (tryGit(workDir, ["symbolic-ref", "--short", "-q", "HEAD"]) ?? "").trim();
	if (!branch) return stop("unsafe", "HEAD is detached — it is not an ordinary abandoned run branch");
	const ahead = tryGit(workDir, ["rev-list", "--count", `${input.branch ? `origin/${input.branch}` : "@{u}"}..HEAD`]);
	if (ahead === null) return stop("unsafe", "the checkout's published state could not be determined, so unpublished commits cannot be ruled out");
	if (Number(ahead.trim()) > 0) return stop("unsafe", `${ahead.trim()} commit${ahead.trim() === "1" ? "" : "s"} here are not on the remote — unpublished work is never touched (and never pushed by a recovery)`);

	const blobs = new Map<string, string | null | "?">();
	for (const e of es) blobs.set(e.path, blobOf(workDir, e.path));
	const unreadable = es.find((e) => blobs.get(e.path) === "?");
	if (unreadable) return stop("unsafe", `${unreadable.path} could not be read in full, so a copy could not be verified`);
	const digest = digestOf(es, blobs);
	base.digest = digest;

	const wins = input.windows.filter((w) => Number.isFinite(w.from) && Number.isFinite(w.to) && w.to >= w.from);
	if (wins.length === 0) return stop("unsafe", "no ended run of this repo is on record, so the changes cannot be attributed to one");
	for (const e of es) {
		const at = writtenAt(workDir, e.path);
		if (at === null) return stop("unsafe", `${e.path} has no readable write time`);
		if (now - at < quiet) return stop("unsafe", `${e.path} was written ${Math.max(0, Math.round((now - at) / 1000))}s ago — something may still be writing here`);
		if (!wins.some((w) => at >= w.from - slack && at <= w.to + slack)) return stop("unsafe", `${e.path} was not written during any run of this repo, so it is not provably an abandoned run's`);
	}
	if (input.expect && (input.expect.head !== head || input.expect.digest !== digest)) return stop("changed", "the checkout changed since it was inspected; nothing was touched");
	if (input.inspectOnly) return { ...base, ok: true, outcome: "nothing", reason: "inspect only", digest };

	// ── Act. Everything above is re-read here, in this synchronous call, so no other request interleaves. ──
	const stamp = new Date(now).toISOString().replace(/[-:]/g, "").split(".")[0];
	const message = `pags-recovered ${stamp} ${input.label}`;
	const untracked = new Set(es.filter((e) => e.code === "??").map((e) => e.path));
	try {
		git(workDir, ["stash", "push", "--include-untracked", "-m", message]);
	} catch (e) {
		return stop("failed", `the stash failed: ${clipLine(String((e as { stderr?: unknown }).stderr || (e as Error).message).split("\n")[0], 160)}`, { clean: (tryGit(workDir, ["status", "--porcelain"]) ?? "x").trim() === "" });
	}
	const mine = (tryGit(workDir, ["stash", "list", "--format=%H %s"]) ?? "").split("\n").find((l) => l.endsWith(message));
	if (!mine) return stop("uncertain", "the stash entry was not found after saving it, so the result cannot be trusted");
	const commit = mine.split(" ")[0];
	const ref = `refs/pags/recovered/${stamp}`;
	try {
		git(workDir, ["update-ref", ref, commit]);
	} catch {
		return stop("uncertain", "the stash was saved but its local ref could not be written", { backup: null });
	}
	const backup = { kind: "local-ref" as const, ref, commit };
	let verified = 0;
	for (const e of es) {
		const want = blobs.get(e.path) ?? null;
		const spec = untracked.has(e.path) ? `${commit}^3:${e.path}` : `${commit}:${e.path}`;
		const got = want === null ? (tryGit(workDir, ["cat-file", "-e", spec]) === null ? null : "present") : (tryGit(workDir, ["rev-parse", spec]) ?? "").trim() || null;
		if (got !== want) return stop("uncertain", `${e.path} was not saved exactly as it was read; the whole stash is kept at ${ref}`, { backup, clean: entries(workDir).length === 0 });
		verified++;
	}
	const after = entries(workDir);
	if (after.length > 0) return stop("uncertain", `the checkout still has ${after.length} changed file${after.length === 1 ? "" : "s"} after the stash`, { backup, verified: { paths: verified } });
	let pulled: RecoverResult["pulled"];
	try {
		const r = fastForwardRepo(workDir, { branch: input.branch });
		pulled = { changed: r.changed, from: r.from, to: r.to, commits: r.commits, ...(r.refused ? { refused: r.refused } : {}), ...(r.error ? { error: r.error } : {}) };
	} catch (e) {
		pulled = { changed: false, from: null, to: null, commits: null, error: e instanceof Error ? e.message : String(e) };
	}
	const newHead = (tryGit(workDir, ["rev-parse", "HEAD"]) ?? "").trim() || null;
	const clean = entries(workDir).length === 0;
	const ok = clean && !pulled.error && !pulled.refused;
	return { ...base, ok, outcome: ok ? "preserved" : "uncertain", head: newHead, backup, verified: { paths: verified }, clean, pulled, ...(ok ? {} : { reason: `the work is preserved at ${ref}, but the fast-forward did not complete: ${pulled.error ?? pulled.refused ?? "the checkout is not clean"}` }) };
}
