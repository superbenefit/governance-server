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
		// Every outbound request fails, so sync() stops at the pin and records it (sync.test.ts covers the rest).
		const before = await env.DB.prepare("SELECT * FROM sync_state").first();
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const ctx = createExecutionContext();
			const controller = createScheduledController({ cron: "0 */12 * * *", scheduledTime: 0 });
			await expect(worker.scheduled(controller, env, ctx)).resolves.toBeUndefined();
			await waitOnExecutionContext(ctx);
			expect(log).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ event: "sync", outcome: "failed", error: expect.stringMatching(/^pin: /) });
			const after = await env.DB.prepare("SELECT last_run_at, last_error FROM sync_state").first<{ last_run_at: number; last_error: string }>();
			expect(after?.last_run_at).toBeTypeOf("number");
			expect(after?.last_error).toMatch(/^pin: /);
		} finally {
			fetch.mockRestore();
			log.mockRestore();
			await env.DB.prepare("UPDATE sync_state SET last_run_at = ?, last_error = ?").bind(before?.last_run_at ?? null, before?.last_error ?? null).run();
		}
	});
});
