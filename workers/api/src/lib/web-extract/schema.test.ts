import { describe, expect, it } from "vitest";
import { resultProblem, schemaProblem } from "./schema.js";

const SCHEMA = {
	type: "object",
	required: ["title", "chords"],
	additionalProperties: false,
	properties: {
		title: { type: "string", minLength: 1, maxLength: 20 },
		chords: { type: "array", minItems: 1, items: { type: "object", required: ["name"], properties: { name: { type: "string", pattern: "^[A-G]" } } } },
		year: { type: ["integer", "null"], minimum: 1900 },
		kind: { enum: ["song", "hymn"] },
	},
};

describe("web.extract schema (#1751)", () => {
	it("accepts the keywords it can enforce", () => expect(schemaProblem(SCHEMA)).toBeNull());

	it("refuses a schema it cannot enforce, instead of passing results it never checked", () => {
		expect(schemaProblem({ type: "object", properties: { a: { $ref: "#/definitions/a" } } })).toMatch(/\$ref is not supported/);
		expect(schemaProblem({ type: "object", oneOf: [] })).toMatch(/oneOf/);
		expect(schemaProblem({ type: "array" })).toMatch(/must be "object"/);
		expect(schemaProblem("nope")).toMatch(/JSON Schema object/);
		expect(schemaProblem({ type: "object", properties: { a: { type: "string", pattern: "(" } } })).toMatch(/pattern/);
	});

	it("validates nested results", () => {
		expect(resultProblem(SCHEMA, { title: "Earth Angel", chords: [{ name: "C" }], year: null, kind: "song" })).toBeNull();
		expect(resultProblem(SCHEMA, { chords: [{ name: "C" }] })).toBe("result.title is required");
		expect(resultProblem(SCHEMA, { title: "x".repeat(21), chords: [{ name: "C" }] })).toMatch(/longer than 20/);
		expect(resultProblem(SCHEMA, { title: "T", chords: [] })).toMatch(/fewer than 1/);
		expect(resultProblem(SCHEMA, { title: "T", chords: [{ name: "Z" }] })).toBe("result.chords[0].name does not match the required pattern");
		expect(resultProblem(SCHEMA, { title: "T", chords: [{ name: "C" }], extra: 1 })).toMatch(/not an allowed property/);
		expect(resultProblem(SCHEMA, { title: "T", chords: [{ name: "C" }], year: 1800 })).toMatch(/below 1900/);
		expect(resultProblem(SCHEMA, { title: "T", chords: [{ name: "C" }], year: 1950.5 })).toMatch(/integer/);
		expect(resultProblem(SCHEMA, { title: "T", chords: [{ name: "C" }], kind: "other" })).toMatch(/allowed values/);
		expect(resultProblem(SCHEMA, { title: null, chords: [{ name: "C" }] })).toMatch(/must be string/);
	});
});
