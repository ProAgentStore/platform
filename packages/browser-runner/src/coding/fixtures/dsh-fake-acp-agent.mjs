// A SYNTHETIC ACP v1 agent for #1757's tests. It is not DeepSeek, calls no network and holds no credential: it speaks the same newline-delimited JSON-RPC a
// `dsh --profile acp` process would, and does what the PROMPT TEXT says, so a test can force each lifecycle path. Diagnostics go to files the test names.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const countFile = flag("count");
const proto = Number(flag("proto") ?? 1);
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (u) => send({ method: "session/update", params: { sessionId: "sess-1", update: u } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
let nextAgentId = 9000;
const waiting = new Map();

createInterface({ input: process.stdin }).on("line", (line) => {
	const m = JSON.parse(line);
	if (m.id !== undefined && m.method === undefined) return waiting.get(m.id)?.(m.result);
	if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: proto, agentCapabilities: {}, agentInfo: { name: "synthetic-dsh", version: "0" } } });
	if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "sess-1" } });
	if (m.method === "session/close") {
		send({ id: m.id, result: {} });
		return setTimeout(() => process.exit(0), 20);
	}
	if (m.method === "session/cancel") return cancelHandler?.();
	if (m.method === "session/prompt") {
		if (countFile) appendFileSync(countFile, "prompt\n");
		return run(m.id, m.params.prompt[0].text);
	}
	if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "no such method" } });
});

let cancelHandler = null;
const end = (id, stopReason = "end_turn") => send({ id, result: { stopReason } });

function run(id, text) {
	const [cmd, arg] = [text.split(":")[0], text.slice(text.indexOf(":") + 1)];
	if (cmd === "hello") {
		chunk("Hel");
		chunk("lo");
		update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "run_terminal_command", kind: "execute", status: "pending", rawInput: { command: "echo hi" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi\n" } }] });
		update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "edit", kind: "edit", status: "pending", rawInput: {} });
		update({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed" });
		update({ sessionUpdate: "usage_update" });
		chunk("done");
		return end(id);
	}
	if (cmd === "report") {
		writeFileSync(arg, JSON.stringify({ cwd: process.cwd(), argv, env: process.env, node: process.version }));
		return end(id);
	}
	if (cmd === "echo-key") {
		chunk(`my key is ${process.env.DEEPSEEK_API_KEY}`);
		return end(id);
	}
	if (cmd === "permission") {
		const reqId = nextAgentId++;
		waiting.set(reqId, (result) => {
			writeFileSync(arg, JSON.stringify(result));
			end(id);
		});
		return send({ id: reqId, method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t9", title: "rm -rf build" }, options: [{ optionId: "always", kind: "allow_always", name: "Always" }, { optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Reject" }] } });
	}
	if (cmd === "permission-only-always") {
		const reqId = nextAgentId++;
		waiting.set(reqId, (result) => {
			writeFileSync(arg, JSON.stringify(result));
			end(id);
		});
		return send({ id: reqId, method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t9" }, options: [{ optionId: "always", kind: "allow_always", name: "Always" }] } });
	}
	if (cmd === "hang") {
		const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
		writeFileSync(arg, String(child.pid));
		chunk("working");
		return; // never answers, ignores cancel: the run must be torn down from outside
	}
	if (cmd === "cancel-ok") {
		chunk("started");
		cancelHandler = () => end(id, "cancelled");
		return;
	}
	if (cmd === "exit-401") {
		process.stderr.write(`fatal: 401 Unauthorized: invalid API key ${process.env.DEEPSEEK_API_KEY}\n`);
		return process.exit(1);
	}
	if (cmd === "quota") return send({ id, error: { code: -32000, message: "429 rate limit: insufficient balance" } });
	if (cmd === "max-tokens") return end(id, "max_tokens");
	if (cmd === "garbage") {
		process.stdout.write("this is not json\n");
		process.stdout.write("{broken\n");
		chunk("after noise");
		return end(id);
	}
	return end(id);
}
