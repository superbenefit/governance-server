import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The two secrets wrangler.jsonc requires, as values that open nothing.
process.env.GITHUB_WEBHOOK_SECRET = "test-secret";
process.env.SITE_DEPLOY_HOOK = "https://deploy-hook.test";

// Tests run in the Workers runtime with a local D1 database, as Cloudflare
// documents: https://developers.cloudflare.com/workers/testing/vitest-integration/
export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations("./migrations"),
					// Stand-ins: no test may reach a real provider.
					RPC_URLS: "https://rpc-one.test,https://rpc-two.test",
					IPFS_GATEWAYS: "https://ipfs-one.test,https://ipfs-two.test",
					CELL_WEBHOOK_SECRET: "cell-test-secret",
					CELL_DEPLOY_HOOKS: JSON.stringify({ alpha: "https://alpha-hook.test" }),
				},
				// Only a Workflow with a binding can be followed by a test.
				workflows: { FIRST_LOAD: { name: "governance-first-load", className: "FirstLoad" } },
			},
		})),
	],
	test: {
		include: ["test/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
		// sanitize-html requires a package's folder, which the Workers runtime can't
		// resolve on its own, so Vite bundles it, as Cloudflare documents:
		// https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/#module-resolution
		deps: { optimizer: { ssr: { enabled: true, include: ["sanitize-html"] } } },
	},
});
