import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "./anthropic.js";
import { providerErrorKind } from "./provider-error-kind.js";
import { UserAiProviderError } from "./user-ai-errors.js";

const BLOCKED = "Output blocked by content filtering policy";

describe("provider content-filter refusals (#1767)", () => {
	it("classifies an SSE refusal as final instead of a retryable transport failure", async () => {
		const req = anthropicAdapter.buildRequest({ messages: [{ role: "user", content: "Synthetic catalog request" }] }, "synthetic-model");
		const res = new Response(`data: ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: BLOCKED } })}\n\n`);
		const error = await anthropicAdapter.readSuccess(res, req).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UserAiProviderError);
		expect(error).toMatchObject({ kind: "content_filter", retryable: false, provider: "anthropic", model: "synthetic-model" });
		expect(providerErrorKind(new Error((error as Error).message))).toBe("content_filter");
	});

	it.each([400, 403, 500])("classifies HTTP %s content refusal before credentials/server status and never retries", async (status) => {
		const req = anthropicAdapter.buildRequest({ messages: [] }, "synthetic-model");
		const wire = await anthropicAdapter.parseError(Response.json({ error: { message: BLOCKED } }, { status }), req, "synthetic-key");
		expect(wire).toMatchObject({ kind: "content_filter", retryable: false });
	});

	it("leaves a genuine SSE overload as retryable", async () => {
		const req = anthropicAdapter.buildRequest({ messages: [] }, "synthetic-model");
		const res = new Response(`data: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`);
		await expect(anthropicAdapter.readSuccess(res, req)).rejects.toMatchObject({ retryable: true });
	});
});
