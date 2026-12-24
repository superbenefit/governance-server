import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, vi } from "vitest";

// Every test starts with an empty, migrated database, and a request to the
// network fails: a test hands its stand-in to the code it calls.
beforeEach(async () => {
	await reset();
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
		throw new Error(`unexpected request to ${input instanceof Request ? input.url : String(input)}`);
	});
});
