import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";

describe("entry point", () => {
	it("exports a fetch handler", async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request("https://example.com/"), env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ error: { status: 404, code: "not_found" } });
	});

	it("exports a scheduled handler that runs sync()", async () => {
		// Another run holds the lease, so sync() exits before any request (sync.test.ts covers the rest).
		await env.DB.prepare("UPDATE sync_state SET lease_until = ?").bind(Math.floor(Date.now() / 1000) + 600).run();
		const fetch = vi.spyOn(globalThis, "fetch");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const ctx = createExecutionContext();
			const controller = createScheduledController({ cron: "0 */12 * * *", scheduledTime: 0 });
			await expect(worker.scheduled(controller, env, ctx)).resolves.toBeUndefined();
			await waitOnExecutionContext(ctx);
			expect(fetch).not.toHaveBeenCalled();
			expect(log).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ event: "sync", outcome: "leased" });
		} finally {
			fetch.mockRestore();
			log.mockRestore();
			await env.DB.prepare("UPDATE sync_state SET lease_until = NULL").run();
		}
	});
});
