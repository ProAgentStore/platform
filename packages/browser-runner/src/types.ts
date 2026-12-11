export type RunnerCapability =
	| "browser.playwright"
	| "browser.screenshot"
	| "downloads"
	| "file.upload"
	| "human.approval"
	| "human.takeover"
	| "tmux.control"
	// #1057 slice 1: answers /native/preflight (read-only machine probe for the local_native runtime).
	| "native.preflight"
	// #1057 slice 2: answers the native READ routes (running apps, accessibility tree, Maestro devices and hierarchy).
	| "native.read"
	| "native.act"
	// #1759: the connect-time network guard (web-extract-proxy.ts) is present, so web.extract may be started here.
	| "web.extract.netguard"
	// #1782: POST /browser/read-text answers a copy-mode lookup with the picked elements' innerText.
	| "web.extract.readtext";

export type TaskStatus =
	| "queued"
	| "running"
	| "needs_approval"
	| "needs_human"
	| "blocked"
	| "completed"
	| "failed"
	| "cancelled";

export interface RunnerConfig {
	host: string;
	port: number;
	dataDir: string;
	token?: string;
	instanceId?: string;
	/** Fallback only; an agent/instance browser mode overrides this at launch. */
	headless: boolean;
	/**
	 * This runner PROCESS's id (#896), from the single-instance lock its parent took.
	 *
	 * Reported by `/health` so a contender can prove the process on that port is the one the lock
	 * names — a recycled port answering "ok" is not evidence about our holder.
	 */
	rsid?: string;
	/** Where it was launched from (`tty` | `tmux` | `service` | `headless`), reported for diagnostics. */
	launch?: string;
	/**
	 * The secret from the mode-600 lock file that authorises `POST /control/shutdown`.
	 *
	 * Only a process that can read the owner's own lock knows it, which is what makes a replace an
	 * authorisation. Never sent to the cloud, never logged.
	 */
	controlNonce?: string;
}

export interface RunnerSession {
	id: string;
	createdAt: string;
	status: "active" | "closed";
}

export interface RunnerTask {
	/** Trusted relay instance binding; absent on pre-210 tasks. */
	instanceId?: string;
	id: string;
	type: string;
	status: TaskStatus;
	input: Record<string, unknown>;
	/** Optional card presentation for the console kanban (title always shown; the
	 *  platform derives a human-friendly fallback when these are absent). */
	title?: string;
	subtitle?: string;
	description?: string;
	output?: unknown;
	error?: string;
	requiresApproval: boolean;
	approval?: {
		prompt: string;
		approvedAt?: string;
	};
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
}

export interface RunnerEvent {
	id: string;
	taskId?: string;
	type: string;
	message: string;
	createdAt: string;
	data?: unknown;
}

export interface CreateTaskRequest {
	type: string;
	input?: Record<string, unknown>;
	/** Optional card presentation for the console kanban. */
	title?: string;
	subtitle?: string;
	description?: string;
	requiresApproval?: boolean;
	approvalPrompt?: string;
}

/** A remote-control input event relayed to a human-takeover session. */
export interface TakeoverInput {
	/** `back` / `forward` / `reload` / `navigate` (+ `url`) are the live view's browser controls (#1105). */
	type: "move" | "down" | "up" | "click" | "scroll" | "key" | "text" | "back" | "forward" | "reload" | "navigate";
	url?: string;
	x?: number;
	y?: number;
	deltaX?: number;
	deltaY?: number;
	key?: string;
	code?: string;
	keyCode?: number;
	text?: string;
}

/**
 * One browser action the remote LLM brain asks the runner to perform on the
 * live active page. Elements are addressed by ARIA role + accessible name (the
 * same vocabulary as the snapshot the brain reads) — no CSS selectors.
 */
export interface BrowserAction {
	action: "click" | "type" | "select" | "check" | "upload" | "navigate" | "scroll" | "key" | "wait";
	/** `false` when the owner turned browser screenshots OFF for this run (#1064): no frame is taken at all. */
	screenshot?: boolean;
	/** Frozen owner preference: only explicit false leaves rendered form values visible. */
	blurFormFields?: boolean;
	/** Stable element reference from the snapshot (e.g. "e42"). Resolved via the
	 *  aria-ref selector — unambiguous, preferred over role+name when present. */
	ref?: string;
	/** ARIA role of the target element, e.g. "textbox" | "button" | "link" | "combobox" | "radio" | "checkbox". */
	role?: string;
	/** Accessible name of the target (from the snapshot). */
	name?: string;
	/** Disambiguate when role+name match several elements (default: first). */
	nth?: number;
	/** Text to type / option label to select. */
	text?: string;
	/** Absolute local file path to upload (action: upload). */
	file?: string;
	/** Destination URL (action: navigate). */
	url?: string;
	/** Key to press (action: key), e.g. "Enter" | "Tab" | "Escape". */
	key?: string;
	/** Pixels to scroll vertically (action: scroll, default 600). */
	dy?: number;
	/** Milliseconds to wait (action: wait, capped at 5000). */
	ms?: number;
}
