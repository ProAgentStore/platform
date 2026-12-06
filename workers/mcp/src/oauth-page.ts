/** What the consent and instance-choice pages share: the page style and HTML escaping. */

export function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(ch) =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[ch] || ch,
	);
}

/** Read a single cookie value from the request's Cookie header. */
export function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(/;\s*/)) {
		const eq = part.indexOf("=");
		if (eq > 0 && part.slice(0, eq) === name) return part.slice(eq + 1);
	}
	return null;
}

export const CONSENT_STYLE = `    body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#111827}
    main{max-width:440px;padding:32px;border:1px solid #e5e7eb;border-radius:12px;background:white;box-shadow:0 12px 32px rgba(15,23,42,.08)}
    h1{font-size:22px;margin:0 0 12px}
    p{line-height:1.5;margin:0 0 20px;color:#374151}
    .actions{display:flex;flex-direction:column;gap:12px}
    a{display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;border:1px solid transparent}
    a.github,button.github{background:#111827;color:white}
    a.google,button.google{background:white;color:#111827;border-color:#d1d5db}
    button{font:inherit;display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:8px;font-weight:700;border:1px solid transparent;cursor:pointer}
    label{display:flex;flex-direction:column;gap:6px;font-weight:600;font-size:14px}
    select{font:inherit;padding:8px 10px;border-radius:8px;border:1px solid #d1d5db}
    .note{font-size:13px;margin:0;color:#4b5563}`;
