import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("entry point", () => {
	it("exports a fetch handler", async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request("https://example.com/"), env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
	});

	it("exports a scheduled handler", async () => {
		const ctx = createExecutionContext();
		const controller = createScheduledController({ cron: "*/15 * * * *", scheduledTime: 0 });
		await expect(worker.scheduled(controller, env, ctx)).resolves.toBeUndefined();
		await waitOnExecutionContext(ctx);
	});
});
