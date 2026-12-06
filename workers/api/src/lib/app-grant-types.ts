/** What the console reads about an outside app's grant on an instance (#1752). Ids and display names only: never a token. */
export interface AppGrantView {
	id: string;
	/** `fas:<appId>`. */
	app: string;
	appName: string;
	dailyCap: number;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface AppGrantsResponse {
	grants: AppGrantView[];
}
