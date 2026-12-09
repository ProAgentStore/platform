import { describe, expect, it } from "vitest";
import { appRows } from "../jobs-app.js";

describe("appRows", () => {
	it("reads a single-statement answer (an array of rows)", () => {
		expect(appRows([{ id: "a" }])).toEqual([{ id: "a" }]);
	});

	it("reads a batch answer: the last statement that returned rows (live claim_next_application shape)", () => {
		const batch = {
			results: [
				{ rows: [], meta: { changes: 0 } },
				{ rows: [], meta: { changes: 1 } },
				{ rows: [{ id: "app-1", lease_id: "l-1", status: "tailoring" }], meta: { changes: 1 } },
				{ rows: [], meta: { changes: 0 } },
			],
		};
		expect(appRows(batch)).toEqual([{ id: "app-1", lease_id: "l-1", status: "tailoring" }]);
	});

	it("answers no rows for 'No results found.', an empty batch, or junk", () => {
		expect(appRows("No results found.")).toEqual([]);
		expect(appRows({ results: [{ rows: [], meta: {} }] })).toEqual([]);
		expect(appRows(null)).toEqual([]);
	});
});
