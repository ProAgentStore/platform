import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect as netConnect } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuardProxy } from "./web-extract-proxy.js";

/** DNS: `rebind.test` answers public once, then loopback; `lan.test` is 192.168.x; `public.test` is public. */
const dns = vi.hoisted(() => ({ rebindCalls: 0 }));
vi.mock("node:dns/promises", () => ({
	lookup: vi.fn(async (host: string) => {
		if (host === "rebind.test") return [{ address: dns.rebindCalls++ === 0 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
		if (host === "lan.test") return [{ address: "192.168.1.20", family: 4 }];
		if (host === "mixed.test") return [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.9", family: 4 }];
		if (host === "public.test") return [{ address: "93.184.216.34", family: 4 }];
		if (host === "local.test") return [{ address: "127.0.0.1", family: 4 }];
		return [{ address: host, family: host.includes(":") ? 6 : 4 }];
	}),
}));
// The "public" address is not reachable from a test: connections to it land on the local fixture instead, and are recorded.
const dialled: string[] = [];
let fixturePort = 0;
let realProxyPort = 0; // the test client's own connection to the proxy is not a dial the proxy made
vi.mock("node:net", async (importOriginal) => {
	const net = await importOriginal<typeof import("node:net")>();
	return { ...net, connect: (opts: { host: string; port: number }) => { if (opts.port === realProxyPort) return net.connect(opts); dialled.push(opts.host); return net.connect({ host: "127.0.0.1", port: fixturePort }); } };
});

let proxy: GuardProxy;
let fixture: Server;
const reports: string[] = [];
const upgraded: Socket[] = [];
beforeEach(async () => {
	dns.rebindCalls = 0;
	dialled.length = 0;
	reports.length = 0;
	fixture = createServer((_req, res) => res.end("hello from the fixture"));
	fixture.on("upgrade", (_req, socket) => { upgraded.push(socket); socket.on("end", () => socket.end()); socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); });
	await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
	fixturePort = (fixture.address() as AddressInfo).port;
	proxy = await GuardProxy.start();
	proxy.arm(true, (message) => reports.push(message));
	realProxyPort = Number(new URL(proxy.url).port);
});
afterEach(async () => { await proxy.stop(); for (const s of upgraded.splice(0)) s.destroy(); await new Promise((r) => fixture.close(r)); });

function proxyPort(): number { return Number(new URL(proxy.url).port); }
/** Send raw bytes to the proxy and return the first response head. */
function raw(request: string): Promise<string> {
	return new Promise((resolve) => {
		const socket: Socket = netConnect({ host: "127.0.0.1", port: proxyPort() });
		let data = "";
		socket.on("data", (chunk) => { data += chunk; if (data.includes("\r\n\r\n")) { socket.destroy(); resolve(data); } });
		socket.on("close", () => resolve(data));
		socket.write(request);
	});
}
const connectTo = (target: string) => raw(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
const wsTo = (host: string) => raw(`GET http://${host}/sock HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n`);
function getVia(url: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port: proxyPort(), path: url, headers: { Host: new URL(url).host } }, (res) => {
			let body = "";
			res.on("data", (c) => { body += c; });
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
		});
		req.on("error", reject);
		req.end();
	});
}

describe("web.extract connect-time guard (#1753)", () => {
	it("refuses a hostname that rebinds to loopback after an earlier public answer, and never dials it", async () => {
		await (await import("node:dns/promises")).lookup("rebind.test"); // the pre-check saw a public address
		expect(await connectTo("rebind.test:443")).toMatch(/^HTTP\/1.1 403/);
		expect(dialled).toEqual([]);
		expect(reports.join("\n")).toMatch(/rebind\.test.*127\.0\.0\.1/);
	});

	it("refuses names that resolve to a LAN address, or to a mix that includes one", async () => {
		expect(await connectTo("lan.test:443")).toMatch(/^HTTP\/1.1 403/);
		expect(await connectTo("mixed.test:443")).toMatch(/^HTTP\/1.1 403/);
		expect((await getVia("http://lan.test/admin")).status).toBe(403);
		expect(dialled).toEqual([]);
	});

	it("refuses literal loopback, LAN, metadata, CGNAT and IPv6 ULA targets in tunnels and plain requests", async () => {
		for (const target of ["127.0.0.1:8080", "192.168.0.1:80", "169.254.169.254:80", "100.64.0.1:80", "[fd00::1]:80", "[::1]:80", "localhost:80"]) {
			expect(await connectTo(target), target).toMatch(/^HTTP\/1.1 403/);
		}
		expect((await getVia("http://192.168.0.1/")).status).toBe(403);
		expect(dialled).toEqual([]);
	});

	it("refuses a page's WebSocket upgrade to a private address, and records it", async () => {
		expect(await wsTo("127.0.0.1:9229")).toMatch(/^HTTP\/1.1 403/);
		expect(await wsTo("rebind.test")).toMatch(/^HTTP\/1.1 101/); // first resolution public: this is the unarmed-equivalent control
		dns.rebindCalls = 5;
		expect(await wsTo("rebind.test")).toMatch(/^HTTP\/1.1 403/);
		expect(reports.some((m) => /WebSocket to 127\.0\.0\.1/.test(m))).toBe(true);
		await vi.waitFor(() => expect(upgraded.every((s) => s.destroyed)).toBe(true), { timeout: 2000 }); // closing the page's socket closes the dial it caused
	});

	it("lets public pages through, connecting to the address it checked", async () => {
		expect(await connectTo("public.test:443")).toMatch(/^HTTP\/1.1 200/);
		expect(await getVia("http://public.test/page")).toEqual({ status: 200, body: "hello from the fixture" });
		expect(await wsTo("public.test")).toMatch(/^HTTP\/1.1 101/);
		expect(new Set(dialled)).toEqual(new Set(["93.184.216.34"]));
		expect(reports).toEqual([]);
	});

	it("is a plain pass-through while disarmed", async () => {
		proxy.arm(false, () => undefined);
		expect((await getVia("http://local.test/")).body).toBe("hello from the fixture");
		expect(await connectTo("127.0.0.1:80")).toMatch(/^HTTP\/1.1 200/);
	});
});
