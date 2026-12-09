/**
 * The Original Finder's per-instance settings (#1608), stored at `agent_instances.config.originalFinder`, and the
 * scope that decides which leads are worth researching.
 *
 * Scope: this Finder's own target roles, locations and exclusions. A lead outside it is not researched
 * (`no_original_reason: out_of_scope`) and costs no budget. Auto-submit rules are the Jobs app's (#1772), so the Finder
 * never reads a Runner's stored policy: with no `roles` set, nothing is in scope.
 */
import type { Env } from "../../types.js";
import { readInstanceConfigPair } from "../instance-config.js";
import { includesAny } from "../local-apply/policy.js";

export const FINDER_SETTINGS_KEY = "originalFinder";

export interface OriginalFinderSettings {
	/** Research runs started per rolling 24 hours (retries count). */
	dailyCap: number;
	/** The target roles. Empty = no scope, so no lead is researched. */
	roles: string[];
	locations: string[];
	exclude: string[];
}

export const FINDER_DEFAULTS: OriginalFinderSettings = { dailyCap: 10, roles: [], locations: [], exclude: [] };
export const FINDER_MAX_DAILY_CAP = 50;

const terms = (v: unknown, field: string): string[] | { error: string } => {
	if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)) return { error: `${field} must be a list of up to 50 short phrases` };
	return [...new Set((v as string[]).map((x) => x.trim().toLowerCase()))];
};

/** Merge a patch over the current settings, REFUSING (never clamping) anything invalid. */
export function mergeFinderSettings(current: OriginalFinderSettings, patch: unknown): { settings: OriginalFinderSettings } | { error: string } {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { error: "settings must be an object" };
	const p = patch as Record<string, unknown>;
	const next = { ...current };
	if (p.dailyCap !== undefined) {
		if (typeof p.dailyCap !== "number" || !Number.isInteger(p.dailyCap) || p.dailyCap < 0 || p.dailyCap > FINDER_MAX_DAILY_CAP) return { error: `dailyCap must be a whole number from 0 to ${FINDER_MAX_DAILY_CAP}` };
		next.dailyCap = p.dailyCap;
	}
	for (const key of ["roles", "locations", "exclude"] as const) {
		if (p[key] === undefined) continue;
		const list = terms(p[key], key);
		if ("error" in list) return list;
		next[key] = list;
	}
	return { settings: next };
}

export function effectiveFinderSettings(stored: unknown): { settings: OriginalFinderSettings } | { error: string } {
	return stored === undefined || stored === null ? { settings: FINDER_DEFAULTS } : mergeFinderSettings(FINDER_DEFAULTS, stored);
}

export async function finderSettingsFor(env: Env, instanceId: string, uid: string): Promise<OriginalFinderSettings> {
	const pair = await readInstanceConfigPair(env, instanceId, uid);
	const eff = effectiveFinderSettings((pair?.config as Record<string, unknown> | undefined)?.[FINDER_SETTINGS_KEY]);
	return "error" in eff ? FINDER_DEFAULTS : eff.settings;
}

export interface FinderScope {
	roles: string[];
	locations: string[];
	exclude: string[];
	/** Where it came from, for the reason a lead is out of scope. */
	source: "finder" | "none";
}

/** This Finder's own roles, locations and exclusions; with no roles there is no scope. */
export function finderScope(settings: OriginalFinderSettings): FinderScope {
	return { roles: settings.roles, locations: settings.locations, exclude: settings.exclude, source: settings.roles.length ? "finder" : "none" };
}

/** Null when the lead is worth researching, else why not. */
export function outOfScope(lead: { title?: string; company?: string; location?: string; match_rationale?: string }, scope: FinderScope): string | null {
	if (!scope.roles.length) return "no target roles are configured (set roles on this Finder)";
	if (!includesAny(lead.title, scope.roles)) return "the title matches none of the target roles";
	if (scope.locations.length && !includesAny(lead.location, scope.locations)) return "the location matches none of the target locations";
	if ([lead.title, lead.company, lead.match_rationale].some((t) => includesAny(t, scope.exclude))) return "the lead matches an exclusion";
	return null;
}
