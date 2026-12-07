import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recoverCheckout } from "./checkout-recover.js";

const git = (dir: string, ...argv: string[]) => execFileSync("git", argv, { cwd: dir, encoding: "utf-8" });
let root: string;
let origin: string;
let work: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pags-recover-"));
	origin = join(root, "origin.git");
	work = join(root, "work");
	execFileSync("git", ["init", "--bare", "-b", "main", origin]);
	const seed = join(root, "seed");
	execFileSync("git", ["clone", "-q", origin, seed]);
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"]]) git(seed, "config", k, v);
	writeFileSync(join(seed, "a.txt"), "one\n");
	writeFileSync(join(seed, "gone.txt"), "to delete\n");
	git(seed, "add", ".");
	git(seed, "commit", "-q", "-m", "init");
	git(seed, "push", "-q", "origin", "HEAD:main");
	execFileSync("git", ["clone", "-q", origin, work]);
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"]]) git(work, "config", k, v);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function originMoves() {
	const other = join(root, "other");
	execFileSync("git", ["clone", "-q", origin, other]);
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"]]) git(other, "config", k, v);
	writeFileSync(join(other, "a.txt"), "one\ntwo\n");
	git(other, "commit", "-qam", "upstream edit");
	git(other, "push", "-q", "origin", "HEAD:main");
}
function abandon() {
	writeFileSync(join(work, "a.txt"), "local edit\n");
	mkdirSync(join(work, "sub"));
	writeFileSync(join(work, "sub", "new.txt"), "untracked\n");
	git(work, "fetch", "-q");
}
const now = () => Date.now() + 10 * 60_000; // ten minutes on: everything written so far is quiet
const win = () => [{ from: Date.now() - 60_000, to: Date.now() + 60_000 }];
const base = (extra: object = {}) => ({ label: "recover t1", branch: "main", windows: win(), now: now(), ...extra });

describe("recoverCheckout", () => {
	it("preserves, verifies and fast-forwards an abandoned dirty checkout, on a local ref only", () => {
		originMoves();
		abandon();
		const r = recoverCheckout(work, base());
		expect(r).toMatchObject({ ok: true, outcome: "preserved", clean: true, verified: { paths: 2 } });
		expect(r.pulled?.changed).toBe(true);
		expect(r.backup?.ref).toMatch(/^refs\/pags\/recovered\//);
		expect(git(work, "show", `${r.backup?.commit}:a.txt`)).toBe("local edit\n");
		expect(git(work, "show", `${r.backup?.commit}^3:sub/new.txt`)).toBe("untracked\n");
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("one\ntwo\n");
		expect(git(origin, "for-each-ref", "refs/pags/").trim()).toBe(""); // nothing was published
	});

	it("answers a retry from the first receipt without stashing again", () => {
		abandon();
		const first = recoverCheckout(work, base());
		const again = recoverCheckout(work, base());
		expect(again).toMatchObject({ ok: true, reconciled: true });
		expect(again.backup?.commit).toBe(first.backup?.commit);
		expect(git(work, "stash", "list").trim().split("\n")).toHaveLength(1);
	});

	it("does nothing on a clean checkout", () => {
		expect(recoverCheckout(work, base())).toMatchObject({ ok: true, outcome: "nothing" });
	});

	it("refuses unpublished commits and leaves everything in place", () => {
		writeFileSync(join(work, "mine.txt"), "m\n");
		git(work, "add", "mine.txt");
		git(work, "commit", "-qm", "local only");
		abandon();
		const r = recoverCheckout(work, base());
		expect(r).toMatchObject({ ok: false, outcome: "unsafe" });
		expect(r.reason).toMatch(/not on the remote/);
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("local edit\n");
		expect(git(work, "stash", "list").trim()).toBe("");
	});

	it("refuses when there is no run on record or the edit is outside every run window", () => {
		abandon();
		expect(recoverCheckout(work, base({ windows: [] }))).toMatchObject({ outcome: "unsafe" });
		const r = recoverCheckout(work, base({ windows: [{ from: 1, to: 2 }] }));
		expect(r).toMatchObject({ outcome: "unsafe" });
		expect(r.reason).toMatch(/not provably/);
		expect(existsSync(join(work, "sub", "new.txt"))).toBe(true);
	});

	it("refuses a path written moments ago (a live writer)", () => {
		abandon();
		expect(recoverCheckout(work, { ...base(), now: Date.now() + 1000 })).toMatchObject({ outcome: "unsafe" });
	});

	it("refuses while a merge is in progress", () => {
		abandon();
		writeFileSync(join(work, ".git", "MERGE_HEAD"), `${git(work, "rev-parse", "HEAD").trim()}\n`);
		expect(recoverCheckout(work, base())).toMatchObject({ outcome: "unsafe" });
	});

	it("race: a change after the inspection is refused as changed, and nothing is stashed", () => {
		originMoves();
		abandon();
		const seen = recoverCheckout(work, base({ inspectOnly: true }));
		expect(seen.digest).toBeTruthy();
		writeFileSync(join(work, "a.txt"), "edited again by a person\n");
		const r = recoverCheckout(work, base({ expect: { head: seen.head, digest: seen.digest } }));
		expect(r).toMatchObject({ ok: false, outcome: "changed" });
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("edited again by a person\n");
		expect(git(work, "stash", "list").trim()).toBe("");
	});

	it("race: a changed HEAD since the inspection is refused", () => {
		abandon();
		const seen = recoverCheckout(work, base({ inspectOnly: true }));
		expect(recoverCheckout(work, base({ expect: { head: "0".repeat(40), digest: seen.digest } }))).toMatchObject({ outcome: "changed" });
	});

	it("an unchanged state matches its own inspection and proceeds", () => {
		abandon();
		const seen = recoverCheckout(work, base({ inspectOnly: true }));
		expect(seen).toMatchObject({ ok: true, files: 2 });
		expect(recoverCheckout(work, base({ expect: { head: seen.head, digest: seen.digest } }))).toMatchObject({ ok: true, outcome: "preserved" });
	});

	it("a deletion is preserved and verified", () => {
		rmSync(join(work, "gone.txt"));
		const r = recoverCheckout(work, base());
		expect(r).toMatchObject({ ok: true, outcome: "preserved", verified: { paths: 1 } });
		expect(existsSync(join(work, "gone.txt"))).toBe(true); // stash restored the tree to HEAD
	});

	it("unknown published state (no such upstream branch) is a refusal that touches nothing", () => {
		abandon();
		const r = recoverCheckout(work, base({ branch: "no-such-branch" }));
		expect(r).toMatchObject({ ok: false, outcome: "unsafe", backup: null });
		expect(git(work, "stash", "list").trim()).toBe("");
	});

	it("uncertain: a fast-forward that cannot complete keeps the verified work and does not claim recovery", () => {
		originMoves();
		abandon();
		git(work, "remote", "set-url", "origin", join(root, "missing.git")); // the remote vanishes after the checkout was inspected
		const r = recoverCheckout(work, base());
		expect(r.ok).toBe(false);
		expect(r.outcome).toBe("uncertain");
		expect(r.backup?.ref).toMatch(/^refs\/pags\/recovered\//);
		expect(r.verified?.paths).toBe(2);
		expect(git(work, "show", `${r.backup?.commit}:a.txt`)).toBe("local edit" + String.fromCharCode(10));
	});
});
