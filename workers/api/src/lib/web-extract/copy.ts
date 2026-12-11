/**
 * Copy mode (#1780): the platform, not the model, takes the requested text off the page.
 *
 * The model only points at elements (`[ref=eN]`) of the page it is looking at. This reads those
 * elements' subtrees out of the SAME accessibility snapshot the model saw, in document order, and
 * returns the text verbatim — roles, refs, attributes and `/url:` lines stripped, line structure
 * kept. Pure and I/O-free so the loop can use it and tests can drive it with a literal snapshot.
 *
 * Snapshot shape (Playwright MCP, YAML): `- role "name" [attr] [ref=eN]: inline text`, children
 * indented under it, bare text nodes as `- text: value`. Values that need quoting are double-quoted
 * with JSON-style escapes (plus `\xNN`); keys that need quoting are single-quoted.
 */

interface Node {
	line: number;
	indent: number;
	role: string;
	name: string;
	ref: string | null;
	inline: string;
	children: Node[];
}

const KEY_RE = /^([\w-]+)(?:\s+("(?:[^"\\]|\\.)*"))?((?:\s+\[[^\]]*\])*)$/;

function unquoteValue(v: string): string {
	const s = v.trim();
	if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
		try { return JSON.parse(s.replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1")) as string; } catch { return s.slice(1, -1); }
	}
	if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
	return s;
}

function parseNode(raw: string, line: number): Node | null {
	const indent = raw.length - raw.trimStart().length;
	let body = raw.trim();
	if (!body.startsWith("- ")) return null;
	body = body.slice(2);
	if (body.startsWith("/")) return null; // `/url: …`, `/placeholder: …`: attributes, not text
	let key = body;
	let inline = "";
	if (body.startsWith("'")) {
		const m = body.match(/^'((?:[^']|'')*)'(?::\s*(.*))?$/);
		if (!m) return null;
		key = m[1].replace(/''/g, "'");
		inline = m[2] ? unquoteValue(m[2]) : "";
	} else {
		const m = body.match(/^([\w-]+(?:\s+"(?:[^"\\]|\\.)*")?(?:\s+\[[^\]]*\])*)(?::(?:\s+(.*))?)?$/);
		if (m) { key = m[1]; inline = m[2] ? unquoteValue(m[2]) : ""; }
	}
	const k = key.match(KEY_RE);
	if (!k) return { line, indent, role: "", name: "", ref: null, inline: inline || key, children: [] };
	const name = k[2] ? unquoteValue(k[2]) : "";
	const ref = k[3]?.match(/\[ref=([^\]]+)\]/)?.[1] ?? null;
	return { line, indent, role: k[1], name, ref, inline, children: [] };
}

function parseSnapshot(snapshot: string): Node[] {
	const all: Node[] = [];
	const stack: Node[] = [];
	snapshot.split("\n").forEach((raw, line) => {
		const node = parseNode(raw, line);
		if (!node) return;
		while (stack.length && stack[stack.length - 1].indent >= node.indent) stack.pop();
		if (stack.length) stack[stack.length - 1].children.push(node);
		stack.push(node);
		all.push(node);
	});
	return all;
}

/** The text lines of a subtree in document order. An unlabelled-by-children leaf contributes its accessible name. */
function textOf(node: Node, out: string[]): void {
	if (node.role === "text") { if (node.inline) out.push(node.inline); return; }
	if (node.role === "img") return;
	const before = out.length;
	if (node.inline) out.push(node.inline);
	for (const c of node.children) textOf(c, out);
	if (out.length === before && node.name) out.push(node.name);
}

export type CopyResult = { ok: true; text: string; refs: string[] } | { ok: false; reason: string };

/** The tidied text of copied lines: one newline style, no leading blank lines, no trailing blank space. */
export function tidyCopiedText(raw: string): string {
	return raw.replace(/\r\n?/g, "\n").replace(/^\s*\n+/, "").replace(/\n\s*$/, "");
}

/**
 * The verbatim text of `refs` on this snapshot, or why it cannot be taken. `refs` of the result are the
 * refs actually copied: document order, an element inside another picked one left out (#1782 reads these
 * from the live page instead of the snapshot).
 */
export function copyTextFromRefs(snapshot: string, refs: string[]): CopyResult {
	const nodes = parseSnapshot(snapshot);
	const lines: string[] = [];
	const last = (n: Node): number => (n.children.length ? last(n.children[n.children.length - 1]) : n.line);
	const picked: Node[] = [];
	for (const ref of refs) {
		const node = nodes.find((n) => n.ref === ref);
		if (!node) return { ok: false, reason: `ref "${ref}" is not on the current page; point only at elements in the current snapshot` };
		picked.push(node);
	}
	// Document order, and an element inside another picked one is not copied twice.
	let end = -1;
	const copied: string[] = [];
	for (const node of picked.sort((x, y) => x.line - y.line)) {
		if (node.line <= end) continue;
		end = last(node);
		textOf(node, lines);
		if (node.ref) copied.push(node.ref);
	}
	const text = tidyCopiedText(lines.join("\n"));
	if (!text.trim()) return { ok: false, reason: "the elements you pointed at hold no text on this page" };
	return { ok: true, text, refs: copied };
}
