import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchRunnerBrowser } from "./browser-launch.js";
import { ensureTestChromiumInstalled } from "./test-chromium.js";
import { setWebExtractGuard } from "./web-extract-sandbox.js";

/**
 * #1753 against a real Chromium: a page in an armed context cannot reach a loopback/LAN service by
 * fetch, XHR or WebSocket (the fixture here stands in for the owner's router), the refusal lands in
 * the report, and an unarmed context sharing the session is untouched.
 */
describe("web.extract connect-time guard in a real browser (#1753)", () => {
	let dir: string;
	let lan: Server;
	let lanPort = 0;
	let owned: Awaited<ReturnType<typeof launchRunnerBrowser>>;
	const hits: string[] = [];
	const upgraded: import("node:net").Socket[] = [];

	beforeAll(async () => {
		ensureTestChromiumInstalled();
		dir = mkdtempSync(join(tmpdir(), "pags-guard-"));
		lan = createServer((req, res) => { hits.push(`http ${req.url}`); res.setHeader("Access-Control-Allow-Origin", "*"); res.end("router admin"); });
		lan.on("upgrade", (req, socket) => {
			hits.push("ws");
			const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			socket.on("error", () => undefined);
			upgraded.push(socket);
		});
		await new Promise<void>((r) => lan.listen(0, "127.0.0.1", r));
		lanPort = (lan.address() as AddressInfo).port;
		owned = await launchRunnerBrowser({ headless: true, engine: "chromium", profilePolicy: "ephemeral", preference: "isolated", profileRoot: dir });
	}, 120_000);
	afterAll(async () => {
		await owned?.stop();
		for (const s of upgraded) s.destroy();
		lan?.closeAllConnections();
		await new Promise((r) => lan?.close(r));
		rmSync(dir, { recursive: true, force: true });
	});

	const probe = (page: import("playwright").Page) => page.evaluate(async (port) => {
		const outcome = async (fn: () => Promise<unknown>) => fn().then(() => "reached", () => "refused");
		const ws = () => new Promise<void>((resolve, reject) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onopen = () => { s.close(); resolve(); }; s.onerror = () => reject(new Error("ws")); });
		return { fetch: await outcome(() => fetch(`http://127.0.0.1:${port}/admin`)), ws: await outcome(ws) };
	}, lanPort);

	it("refuses fetch and WebSocket to a private address, and records both", async () => {
		const reported: string[] = [];
		await setWebExtractGuard(owned.context, true, (message) => reported.push(message));
		const page = await owned.context.newPage();
		await page.goto("about:blank");
		expect(await probe(page)).toEqual({ fetch: "refused", ws: "refused" });
		expect(hits).toEqual([]);
		expect(reported.length).toBeGreaterThanOrEqual(2);
		expect(reported.some((m) => m.startsWith(`Blocked a request to 127.0.0.1:${lanPort}`))).toBe(true); // fetch: caught by name, before it leaves
		expect(reported.some((m) => m.startsWith(`Blocked connection to 127.0.0.1:${lanPort}`))).toBe(true); // WebSocket: caught at connect time by the proxy
		await page.close();
	}, 60_000);

	it("leaves an ordinary task sharing the session alone once disarmed", async () => {
		await setWebExtractGuard(owned.context, false);
		const page = await owned.context.newPage();
		await page.goto("about:blank");
		expect(await probe(page)).toEqual({ fetch: "reached", ws: "reached" });
		await page.close();
	}, 60_000);
});
