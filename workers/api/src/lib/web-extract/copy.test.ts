import { describe, expect, it } from "vitest";
import { copyTextFromRefs } from "./copy.js";

const SNAP = [
	'- banner [ref=e1]:',
	'  - link "Home" [ref=e2] [cursor=pointer]:',
	"    - /url: /",
	'- main [ref=e3]:',
	'  - heading "Synthetic Song" [level=1] [ref=e4]',
	'  - generic [ref=e5]:',
	"    - text: first synthetic line",
	'    - text: "second: with a colon"',
	'    - paragraph [ref=e6]: third synthetic line',
	'    - generic [ref=e7]:',
	'      - text: "quote \\"inside\\" and \\x01 ctl"',
	'    - link "a named leaf" [ref=e8]:',
	"      - /url: /x",
	'  - img "decorative" [ref=e9]',
	'  - generic [ref=e10]:',
	'    - text: "   "',
].join("\n");

describe("copyTextFromRefs (#1780)", () => {
	it("copies a subtree in document order, one line per text node, with no roles, refs or markup", () => {
		const r = copyTextFromRefs(SNAP, ["e5"]);
		expect(r).toMatchObject({ ok: true, text: ["first synthetic line", "second: with a colon", "third synthetic line", 'quote "inside" and \x01 ctl', "a named leaf"].join("\n") });
	});

	it("joins several refs with line breaks in document order and skips a ref already inside another", () => {
		expect(copyTextFromRefs(SNAP, ["e4", "e6", "e5"])).toMatchObject({ ok: true, text: ["Synthetic Song", "first synthetic line", "second: with a colon", "third synthetic line", 'quote "inside" and \x01 ctl', "a named leaf"].join("\n") });
	});

	it("an unknown ref and a whitespace-only region are refused with a reason", () => {
		expect(copyTextFromRefs(SNAP, ["e99"])).toMatchObject({ ok: false, reason: expect.stringContaining("not on the current page") });
		expect(copyTextFromRefs(SNAP, ["e10"])).toMatchObject({ ok: false });
		expect(copyTextFromRefs(SNAP, ["e9"])).toMatchObject({ ok: false });
	});

	it("does not match a ref that only appears inside page text", () => {
		expect(copyTextFromRefs('- text: "[ref=e1]"', ["e1"])).toMatchObject({ ok: false });
	});
});
