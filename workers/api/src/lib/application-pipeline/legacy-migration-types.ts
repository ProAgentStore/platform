/** The shapes of the legacy-application move (#1772), imported by the console to type its copy; no imports, so it stays a leaf. */
export type MigrationOutcome = "would_migrate" | "migrated" | "kept" | "failed";
export interface MigratedApplication {
	legacyId: string;
	title: string;
	company: string;
	legacyStatus: string;
	jobsStatus: string;
	documents: string[];
	questions: number;
	outcome: MigrationOutcome;
	jobsApplicationId?: string;
	link?: string;
	legacyRow?: "deleted" | "emptied";
	reason?: string;
}
export interface LegacyMigrationReport {
	dryRun: boolean;
	instanceId: string;
	/** Applications the legacy table still holds for this owner before this call. */
	found: number;
	/** Grants this instance lacks (`<app>.<tool>`); a real run does not start while any is missing. */
	missingGrants: string[];
	applications: MigratedApplication[];
	migrated: number;
	kept: number;
	failed: number;
	board: string;
}
