/** #1752 — an app grant is named for the store it came from, so the owner sees who they are revoking. */
import { describe, expect, it } from "vitest";
import { appGrantSource } from "./appGrants";

describe("appGrantSource", () => {
	it("names a FreeAppStore app grant for the app", () => {
		expect(appGrantSource("fas:chordbook")).toBe("FreeAppStore app chordbook");
	});
	it("shows any other source as it is", () => {
		expect(appGrantSource("other:thing")).toBe("other:thing");
	});
});
