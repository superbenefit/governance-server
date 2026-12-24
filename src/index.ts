// Worker entry point (docs/PLAN.md §6): the read-only API, the governance
// repository's webhook, the cron (the chain sync, the documents check and the
// cells), and the Workflow that does the same once, on demand.

import { app } from "./api/app";
import { refresh } from "./cells/refresh";
import { handleWebhook, WEBHOOK_PATH } from "./documents/webhook";
import { sync } from "./sync/sync";

export { app };
export { FirstLoad } from "./first-load";

export default {
	fetch(request, env, ctx): Promise<Response> {
		// The webhook is the one route that takes a POST, so it bypasses the app.
		if (new URL(request.url).pathname === WEBHOOK_PATH) return handleWebhook(request, env, ctx);
		return Promise.resolve(app.fetch(request, env, ctx));
	},

	// §4: each cron tick runs one sync(), then one refresh(): the documents
	// check, which is the fallback for a missed webhook delivery, and the
	// cells, whose list starts from the members sync() stored. Neither throws;
	// each records its failures in D1 and its log lines.
	async scheduled(_controller, env, ctx): Promise<void> {
		await sync(env);
		await refresh(env, { purge: (tags) => ctx.cache?.purge({ tags }) ?? Promise.resolve() });
	},
} satisfies ExportedHandler<Env>;
