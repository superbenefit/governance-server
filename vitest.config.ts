import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
	// Read on the Node side and applied inside the Workers runtime by
	// test/apply-migrations.ts, so every test sees the real schema.
	const migrations = await readD1Migrations(new URL("./migrations", import.meta.url).pathname);

	return {
		plugins: [
			cloudflareTest({
				wrangler: { configPath: "./wrangler.jsonc" },
				miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
			}),
		],
		test: {
			setupFiles: ["./test/apply-migrations.ts"],
			// sanitize-html is CommonJS with a dependency tree the Workers
			// module fallback cannot resolve; pre-bundle it with Vite.
			deps: { optimizer: { ssr: { enabled: true, include: ["sanitize-html"] } } },
		},
	};
});
