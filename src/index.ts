// Worker entry point (docs/PLAN.md §6): the read-only API and the cron sync.
// The API (src/api/) is a stub until #16.

import { sync } from "./sync/sync";

export default {
	async fetch(_request, _env, _ctx): Promise<Response> {
		return new Response(null, { status: 404 });
	},

	// §4: one sync() per cron tick. sync() never throws; it records failures
	// in sync_state.last_error and its log line.
	async scheduled(_controller, env, _ctx): Promise<void> {
		await sync(env);
	},
} satisfies ExportedHandler<Env>;
