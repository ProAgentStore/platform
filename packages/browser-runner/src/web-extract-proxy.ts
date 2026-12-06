import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { isPrivateAddress, publicWebUrlProblem, type GuardProxyHandle } from "./web-extract-sandbox.js";

/**
 * The connect-time network guard for `web.extract` (#1753).
 *
 * The browser's whole traffic goes through this loopback-only forward proxy, so the browser never
 * resolves a name itself. For each connection the proxy resolves the name ONCE, checks every
 * address that came back against the private/loopback/link-local/CGNAT/metadata/ULA blocklist, and
 * connects to the very address it checked. A hostname that answers public the first time and
 * `192.168.x.x` the next cannot get through, because there is no second lookup to lie to.
 * CONNECT tunnels (https, wss, and ws through a proxy), plain http and `Upgrade` requests all take the
 * same path. Chosen over route interception because Playwright routing sees URLs, not the connected
 * IP, cannot see WebSockets, and `route.fetch` would re-implement the browser's network stack.
 *
 * While disarmed (an ordinary task sharing the ephemeral session) it is a plain pass-through.
 */
type Report = (message: string, data: Record<string, unknown>) => void;
const HOP_HEADERS = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);

export class GuardProxy implements GuardProxyHandle {
	private armed = false;
	private report: Report = () => undefined;
	private readonly server: Server;
	private readonly sockets = new Set<Socket>();

	private constructor() {
		this.server = createServer((req, res) => void this.plain(req, res));
		this.server.on("connect", (req, client: Socket, head) => void this.tunnel(req.url ?? "", client, head, undefined));
		this.server.on("upgrade", (req, client: Socket, head) => void this.tunnel(req.url ?? "", client, head, req));
		this.server.on("connection", (socket) => { this.sockets.add(socket); socket.on("close", () => this.sockets.delete(socket)); });
	}

	static async start(): Promise<GuardProxy> {
		const proxy = new GuardProxy();
		await new Promise<void>((resolve, reject) => { proxy.server.once("error", reject); proxy.server.listen(0, "127.0.0.1", resolve); });
		return proxy;
	}

	get url(): string { return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`; }

	arm(on: boolean, report: Report): void { this.armed = on; this.report = report; }

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	/** The addresses to connect to for this host, or the reason the connection is refused. */
	private async resolve(host: string): Promise<{ addresses: string[] } | { refused: string }> {
		host = host.replace(/^\[|\]$/g, "");
		if (this.armed) {
			const literal = publicWebUrlProblem(`http://${isIP(host) === 6 ? `[${host}]` : host}/`);
			if (literal) return { refused: literal };
		}
		let found: string[];
		try { found = (await lookup(host, { all: true })).map((a) => a.address); } catch { return { refused: "the name did not resolve" }; }
		if (found.length === 0) return { refused: "the name did not resolve" };
		if (this.armed && found.some(isPrivateAddress)) return { refused: `BLOCKED by the runner — ${host} resolves to a private, loopback, link-local or metadata address (${found.find(isPrivateAddress)}).` };
		return { addresses: found };
	}

	private refuse(host: string, port: number, why: string, kind: string): void {
		this.report(`Blocked ${kind} to ${host}:${port}: ${why}`, { host, port, kind });
	}

	/** Open a connection to the first reachable checked address. */
	private async open(addresses: string[], port: number): Promise<Socket> {
		let last: unknown;
		for (const address of addresses) {
			try {
				return await new Promise<Socket>((resolve, reject) => {
					const socket = connect({ host: address, port });
					socket.once("connect", () => { socket.removeAllListeners("error"); resolve(socket); });
					socket.once("error", reject);
				});
			} catch (error) { last = error; }
		}
		throw last;
	}

	/** CONNECT (target `host:port`) or, with `upgrade`, a `ws://` handshake sent to the proxy. */
	private async tunnel(target: string, client: Socket, head: Buffer, upgrade: IncomingMessage | undefined): Promise<void> {
		client.on("error", () => undefined);
		let host: string;
		let port: number;
		try {
			const url = upgrade ? new URL(target) : new URL(`http://${target}`);
			host = url.hostname;
			port = Number(url.port) || (upgrade ? 80 : 443);
		} catch { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
		const kind = upgrade ? "WebSocket" : "connection";
		const resolved = await this.resolve(host);
		if ("refused" in resolved) {
			this.refuse(host, port, resolved.refused, kind);
			client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		let upstream: Socket;
		try { upstream = await this.open(resolved.addresses, port); } catch { client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
		upstream.on("error", () => client.destroy());
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
		if (upgrade) {
			const url = new URL(target);
			const lines = [`${upgrade.method} ${url.pathname}${url.search} HTTP/1.1`];
			for (let i = 0; i < upgrade.rawHeaders.length; i += 2) if (!/^proxy-/i.test(upgrade.rawHeaders[i])) lines.push(`${upgrade.rawHeaders[i]}: ${upgrade.rawHeaders[i + 1]}`);
			upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		} else client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length) upstream.write(head);
		upstream.pipe(client);
		client.pipe(upstream);
	}

	private async plain(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let url: URL;
		try { url = new URL(req.url ?? ""); } catch { res.writeHead(400).end(); return; }
		if (url.protocol !== "http:") { res.writeHead(400).end(); return; }
		const port = Number(url.port) || 80;
		const resolved = await this.resolve(url.hostname);
		if ("refused" in resolved) {
			this.refuse(url.hostname, port, resolved.refused, "request");
			res.writeHead(403).end();
			return;
		}
		const headers: Record<string, string | string[]> = {};
		for (let i = 0; i < req.rawHeaders.length; i += 2) if (!HOP_HEADERS.has(req.rawHeaders[i].toLowerCase())) headers[req.rawHeaders[i]] = req.rawHeaders[i + 1];
		const out = httpRequest({ createConnection: () => connect({ host: resolved.addresses[0], port }), method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false }, (inbound) => {
			res.writeHead(inbound.statusCode ?? 502, inbound.headers);
			inbound.pipe(res);
		});
		out.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
		res.on("close", () => out.destroy());
		req.pipe(out);
	}
}
