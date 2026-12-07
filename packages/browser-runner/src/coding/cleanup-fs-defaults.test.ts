/**
 * #1747 — the PRODUCTION defaults of the cache pruning are unchanged, proven without executing any of it.
 *
 * Isolating the cleanup tests added optional seams (`home`, `run`, `platform`); with none of them given, `pruneCaches` must still do exactly what the runner relies
 * on: really run `pnpm store prune` and `npm cache clean --force`, and on macOS remove the user's Xcode DerivedData. This file calls those defaults with `node:child_process`
 * replaced by a recorder that runs nothing and `node:os`'s home pointed at a directory it owns — so the real code path is exercised and nothing real can be touched.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ home: "", calls: [] as Array<{ cmd: string; args: readonly string[]; options: unknown }>, failNext: false }));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: (cmd: string, args: readonly string[], options: unknown) => {
		world.calls.push({ cmd, args, options });
		if (world.failNext) {
			world.failNext = false;
			throw new Error("simulated command failure");
		}
		return Buffer.from("");
	},
}));
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => world.home }));

import { pruneCaches } from "./cleanup-fs.js";

let root: string;
let realPath: string | undefined;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "pags-1747-defaults-"));
	// Belt and braces: the stub above stands in for `execFileSync`, but if it ever stopped applying, `pnpm` and `npm` must still not be findable from here.
	realPath = process.env.PATH;
	const empty = join(root, "empty-bin");
	mkdirSync(empty, { recursive: true });
	process.env.PATH = empty;
	world.home = join(root, "home");
	mkdirSync(world.home, { recursive: true });
});
afterEach(() => {
	world.calls.length = 0;
	world.failNext = false;
});
afterAll(() => {
	if (realPath === undefined) delete process.env.PATH;
	else process.env.PATH = realPath;
	rmSync(root, { recursive: true, force: true });
});

const derivedDir = () => join(world.home, "Library", "Developer", "Xcode", "DerivedData");
function seedDerived() {
	mkdirSync(join(derivedDir(), "App-1"), { recursive: true });
	writeFileSync(join(derivedDir(), "App-1", "x.o"), "x");
}

describe("pruneCaches with no injection — the production path", () => {
	it("really invokes `pnpm store prune` and `npm cache clean --force`, with their bounded options", () => {
		const r = pruneCaches({ reposBaseDir: join(root, "none"), busyDirs: [], platform: "linux" });
		expect(world.calls.map((c) => [c.cmd, [...c.args]])).toEqual([["pnpm", ["store", "prune"]], ["npm", ["cache", "clean", "--force"]]]);
		for (const c of world.calls) expect(c.options).toEqual({ stdio: "ignore", timeout: 180_000 });
		expect(r.prunedCaches).toEqual(["pnpm store", "npm cache"]);
	});

	it("a command that fails is not reported as pruned, and the other still runs", () => {
		world.failNext = true;
		const r = pruneCaches({ reposBaseDir: join(root, "none"), busyDirs: [], platform: "linux" });
		expect(r.prunedCaches).toEqual(["npm cache"]);
		expect(world.calls).toHaveLength(2);
	});

	it("on macOS removes the home's Xcode DerivedData — and only that", () => {
		seedDerived();
		const sibling = join(world.home, "Library", "Developer", "Xcode", "Archives", "keep");
		mkdirSync(join(world.home, "Library", "Developer", "Xcode", "Archives"), { recursive: true });
		writeFileSync(sibling, "keep");
		const r = pruneCaches({ reposBaseDir: join(root, "none"), busyDirs: [], platform: "darwin" });
		expect(existsSync(derivedDir())).toBe(false);
		expect(existsSync(sibling)).toBe(true);
		expect(r.prunedCaches).toEqual(["pnpm store", "npm cache", "Xcode DerivedData"]);
	});

	it("elsewhere it leaves DerivedData alone", () => {
		seedDerived();
		pruneCaches({ reposBaseDir: join(root, "none"), busyDirs: [], platform: "linux" });
		expect(existsSync(join(derivedDir(), "App-1", "x.o"))).toBe(true);
	});

	it("the default platform is this machine's (nothing in the production path changed)", () => {
		seedDerived();
		pruneCaches({ reposBaseDir: join(root, "none"), busyDirs: [] });
		expect(existsSync(derivedDir())).toBe(process.platform !== "darwin");
		rmSync(derivedDir(), { recursive: true, force: true });
	});
});
