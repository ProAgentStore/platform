/**
 * The card ids and labels the Tailor and Runner runs still use (#978). The application itself is the Jobs app's (#1772).
 */
import { describe, expect, it } from "vitest";
import { applicationCardId, applicationCardLabel } from "./application-board.js";

describe("one card per application, many runs (#978)", () => {
	it("is keyed on the APPLICATION, so a retry lands on the same card", () => {
		expect(applicationCardId("app-1")).toBe("app-app-1");
		expect(applicationCardId("app-1")).not.toContain("run-");
	});

	it("a lead with no company or location still reads sensibly", () => {
		expect(applicationCardLabel({ lead: { lead: { title: "Staff Engineer" } } } as never)).toMatchObject({ title: "Staff Engineer", subtitle: "" });
		expect(applicationCardLabel({ lead: {} } as never).title).toBe("(untitled job)");
	});
});
