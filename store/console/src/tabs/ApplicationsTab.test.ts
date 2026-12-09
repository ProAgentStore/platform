import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JobsPipelineView } from "../lib/types";
import { JOBS_BOARD_URL, Runs } from "./ApplicationsTab";

const view = (runs: JobsPipelineView["runs"]): JobsPipelineView => ({ board: JOBS_BOARD_URL, runs, legacyApplications: 0 });

describe("the Applications tab is a link to Jobs and this instance's runs (#1772)", () => {
	it("points at the Jobs applications board", () => {
		expect(JOBS_BOARD_URL).toBe("https://jobs.proappstore.online/#/applications");
	});

	it("lists a run with the link to its Jobs application, and never a PAGS application page", () => {
		const html = renderToStaticMarkup(createElement(Runs, { view: view([{ id: "r1", kind: "fill", status: "awaiting_review", jobsApplicationId: "app-1", link: "https://jobs.proappstore.online/#/applications/app-1", error: null, createdAt: 1_700_000_000_000, endedAt: null }]) }));
		expect(html).toContain("Filling");
		expect(html).toContain('href="https://jobs.proappstore.online/#/applications/app-1"');
		expect(html).not.toContain("/instances/");
	});

	it("says what to do when there are no runs", () => {
		expect(renderToStaticMarkup(createElement(Runs, { view: view([]) }))).toContain("schedule trigger");
	});
});
