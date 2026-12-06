/** Outside apps allowed to use an instance (#1752), as the API lists them. Mirrors `workers/api/src/lib/app-grant-types.ts` (checked in types.test.ts). */
export interface AppGrant {
	id: string;
	/** `fas:<appId>`. */
	app: string;
	appName: string;
	dailyCap: number;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface AppGrantsResponse {
	grants: AppGrant[];
}

/** The store an app grant came from, named for the owner: `fas:chordbook` is the FreeAppStore app `chordbook`. */
export function appGrantSource(app: string): string {
	return app.startsWith("fas:") ? `FreeAppStore app ${app.slice(4)}` : app;
}
