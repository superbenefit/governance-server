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

	it("exports a scheduled handler that runs sync() and the documents check", async () => {
		// Every outbound request fails, so sync() stops at the pin and the
		// documents check fails to download (sync.test.ts and documents.test.ts
		// cover the rest). Each records its failure and logs one line.
		const before = await env.DB.prepare("SELECT * FROM sync_state").first();
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const ctx = createExecutionContext();
			const controller = createScheduledController({ cron: "0 */12 * * *", scheduledTime: 0 });
			await expect(worker.scheduled(controller, env, ctx)).resolves.toBeUndefined();
			await waitOnExecutionContext(ctx);
			const lines = log.mock.calls.map((call) => JSON.parse(String(call[0])) as { event: string });
			expect(lines).toHaveLength(2);
			expect(lines.find((line) => line.event === "sync")).toMatchObject({ outcome: "failed", error: expect.stringMatching(/^pin: /) });
			expect(lines.find((line) => line.event === "documents")).toMatchObject({ outcome: "failed", ref: "main", error: expect.stringMatching(/HTTP 503/) });
			const after = await env.DB.prepare("SELECT last_run_at, last_error, documents_error FROM sync_state").first<{ last_run_at: number; last_error: string; documents_error: string }>();
			expect(after?.last_run_at).toBeTypeOf("number");
			expect(after?.last_error).toMatch(/^pin: /);
			expect(after?.documents_error).toMatch(/HTTP 503/);
		} finally {
			fetch.mockRestore();
			log.mockRestore();
			await env.DB.prepare("UPDATE sync_state SET last_run_at = ?, last_error = ?, documents_checked_at = ?, documents_error = ?")
				.bind(before?.last_run_at ?? null, before?.last_error ?? null, before?.documents_checked_at ?? null, before?.documents_error ?? null)
				.run();
		}
	});
});
