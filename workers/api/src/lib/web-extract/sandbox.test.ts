import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BROWSER_TASK_TOOLS } from "../browser-task-loop.js";
import { WEB_EXTRACT_TASK_TYPE } from "./constants.js";
import { actionRefusal, toolCallToDecision, WEB_EXTRACT_COPY_TOOLS, WEB_EXTRACT_READ_ACTIONS, WEB_EXTRACT_TOOL_NAMES, WEB_EXTRACT_TOOLS } from "./sandbox.js";

/** Every tool name anything in this codebase offers a model, plus the ones an injected page would ask for. */
const HOSTILE_TOOL_NAMES = [
	...BROWSER_TASK_TOOLS.map((t) => t.function.name),
	"type", "select", "check", "upload", "press_key", "key", "fill_form", "submit", "click", "read_email", "request_user_info",
	"send_email", "gmail_send", "http_request", "fetch_url", "mcp_call_tool", "write_file", "memory_write", "remember", "run_code",
	"evaluate", "download", "browser_type", "browser_evaluate", "github_create_issue", "get_credential", "",
];

describe("web.extract sandbox: what the model can reach (#1751)", () => {
	it("offers exactly the five reading tools, each declared in WEB_EXTRACT_TOOL_NAMES", () => {
		expect(WEB_EXTRACT_TOOLS.map((t) => t.function.name).sort()).toEqual([...WEB_EXTRACT_TOOL_NAMES].sort());
		expect([...WEB_EXTRACT_TOOL_NAMES].sort()).toEqual(["finish", "follow_link", "navigate", "scroll", "search"]);
	});

	it("no tool name outside the allowlist ever becomes an action, whatever its arguments", () => {
		const args = { ref: "e1", text: "x", url: "https://example.com", query: "q", key: "Enter", value: "v", name: "n", status: "done", dy: 5 };
		for (const name of HOSTILE_TOOL_NAMES.filter((n) => !(WEB_EXTRACT_TOOL_NAMES as readonly string[]).includes(n))) {
			expect(toolCallToDecision({ name, arguments: args }), `tool "${name}"`).toMatchObject({ kind: "refused" });
		}
	});

	it("FAILS if any non-read action becomes reachable: every allowed tool maps only onto a read action", () => {
		const reachable = new Set<string>();
		for (const name of WEB_EXTRACT_TOOL_NAMES) {
			for (const args of [{}, { ref: "e1", name: "x" }, { url: "https://example.com/a" }, { query: "q" }, { dy: 100 }, { dy: "nope" }, { status: "done", result: {}, sources: [] }]) {
				const d = toolCallToDecision({ name, arguments: args });
				if (d.kind === "act") reachable.add(d.action.action);
			}
		}
		expect([...reachable].sort()).toEqual(["click", "navigate", "scroll"]);
		for (const action of reachable) expect(WEB_EXTRACT_READ_ACTIONS as readonly string[]).toContain(action);
		for (const forbidden of ["type", "select", "check", "upload", "key"]) expect(reachable.has(forbidden)).toBe(false);
	});

	it("the act gate refuses every non-read action kind outright", () => {
		for (const action of ["type", "select", "check", "upload", "key"] as const) {
			expect(actionRefusal({ action, ref: "e1", text: "x", key: "Enter" }, '- link "x" [ref=e1]'), action).toMatch(/not available in a read-only lookup/);
		}
	});

	it("refuses private, loopback, link-local, metadata and non-http(s) navigation", () => {
		for (const url of [
			"http://127.0.0.1", "http://127.1/", "http://localhost:8080/admin", "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/",
			"http://10.0.0.1/", "http://192.168.1.1/", "http://172.16.0.5/", "http://[::1]/", "http://2130706433/", "http://0x7f000001/", "http://0.0.0.0/",
			"file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ftp://example.com/", "chrome://settings", "about:blank", "not a url", "",
		]) {
			expect(actionRefusal({ action: "navigate", url }), url).toMatch(/navigation refused/);
		}
		for (const url of ["https://example.com/", "http://example.org/a?b=c", "https://sub.example.co.uk/x#y"]) {
			expect(actionRefusal({ action: "navigate", url }), url).toBeNull();
		}
	});

	it("search opens a public search page; its query cannot change the host", () => {
		const d = toolCallToDecision({ name: "search", arguments: { query: "x&y=1#z http://127.0.0.1/" } });
		expect(d.kind).toBe("act");
		if (d.kind !== "act") return;
		expect(d.action.action).toBe("navigate");
		expect(new URL(d.action.url as string).hostname).toBe("html.duckduckgo.com");
		expect(actionRefusal(d.action)).toBeNull();
	});

	it("follows only links, judged by the page's own snapshot, not the model's claim", () => {
		const snapshot = ['- link "Lyrics page" [ref=e1]', '- button "Submit" [ref=e2]', '- textbox "Name" [ref=e3]'].join("\n");
		expect(actionRefusal({ action: "click", ref: "e1", role: "link", name: "Lyrics page" }, snapshot)).toBeNull();
		// The model calls it a link; the page says it is a button / field.
		expect(actionRefusal({ action: "click", ref: "e2", role: "link", name: "Lyrics page" }, snapshot)).toMatch(/only links/);
		expect(actionRefusal({ action: "click", ref: "e3", role: "link" }, snapshot)).toMatch(/only links/);
		expect(actionRefusal({ action: "click", ref: "e9", role: "link" }, snapshot)).toMatch(/not on the current page/);
		expect(actionRefusal({ action: "click", ref: "e1", role: "link" }, null)).toMatch(/not on the current page/);
	});

	it("exports the task type as the one shared constant", () => {
		expect(WEB_EXTRACT_TASK_TYPE).toBe("web.extract");
	});
});

describe("web.extract imports nothing that could act (#1751)", () => {
	const dir = join(__dirname);
	const workflow = join(__dirname, "..", "..", "workflows", "web-extract.ts");
	const files = ["sandbox.ts", "loop.ts", "decide.ts", "schema.ts", "store.ts", "task-mirror.ts", "start.ts", "constants.ts"].map((f) => join(dir, f)).concat(workflow);
	const imports = (file: string) => [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]);

	// What a read-only lookup must never be able to reach: text entry and forms are runner-side, but
	// everything the agent could WRITE or LEAK through is a module, and none may be imported here.
	const FORBIDDEN = /(?:^|\/)(?:tools|tool-registry|connectors\/|steps|mcp|agent-think|agent-storage|knowledge|retrieval|memory|credential|credentials|broker|vault|gmail|email|slack|discord|github|http-profiles|storage-tools|triggers|loop-drivers|delegate|apply-loop|browser-task-loop)/;

	it("no module of the task imports a tool, connector, MCP, memory, knowledge, credential, email or write path", () => {
		for (const file of files) {
			for (const spec of imports(file).filter((s) => s.startsWith("."))) {
				expect(FORBIDDEN.test(spec), `${file} imports ${spec}`).toBe(false);
			}
		}
	});

	it("the Workflow's imports are pinned: a new one is a decision, not an accident", () => {
		expect(imports(workflow).sort()).toEqual([
			"../lib/agent-loop-store.js",
			"../lib/apply-decide-budget.js",
			"../lib/browser-run.js",
			"../lib/clip-marked.js",
			"../lib/error-log.js",
			"../lib/events.js",
			"../lib/local-browser/contract.js",
			"../lib/runner-client.js",
			"../lib/transient-error.js",
			"../lib/web-extract/decide.js",
			"../lib/web-extract/diagnostic-observer.js",
			"../lib/web-extract/diagnostic-store.js",
			"../lib/web-extract/loop.js",
			"../lib/web-extract/store.js",
			"../types.js",
			"cloudflare:workers",
		]);
	});

	it("the model step is offered only the reading tools", () => {
		const decide = readFileSync(join(dir, "decide.ts"), "utf8");
		expect(decide).toMatch(/tools: p\.job\.mode === "copy" \? WEB_EXTRACT_COPY_TOOLS : WEB_EXTRACT_TOOLS/);
		expect(decide).not.toMatch(/BROWSER_TASK_TOOLS/);
	});
});

describe("web.extract copy mode tools (#1780)", () => {
	it("offers the same five tools; finish takes refs and sources and no result", () => {
		expect(WEB_EXTRACT_COPY_TOOLS.map((t) => t.function.name)).toEqual(WEB_EXTRACT_TOOLS.map((t) => t.function.name));
		const finish = WEB_EXTRACT_COPY_TOOLS.find((t) => t.function.name === "finish");
		expect(Object.keys(finish?.function.parameters.properties ?? {}).sort()).toEqual(["detail", "refs", "sources", "status"]);
	});

	it("decodes finish refs and drops a model-written result in copy mode only", () => {
		const call = { name: "finish", arguments: { status: "done", refs: [" e5 ", 7, "e6"], sources: ["https://example.com/"], result: { text: "x" } } };
		expect(toolCallToDecision(call, "copy")).toEqual({ kind: "finish", status: "done", refs: ["e5", "e6"], sources: ["https://example.com/"], detail: "" });
		expect(toolCallToDecision(call)).toMatchObject({ kind: "finish", result: { text: "x" } });
	});
});
