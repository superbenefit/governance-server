// Worker entry point (docs/PLAN.md §6): the read-only API and the cron sync.
// Both are stubs until the API (src/api/) and sync() (src/sync/) exist.

export default {
	async fetch(_request, _env, _ctx): Promise<Response> {
		return new Response(null, { status: 404 });
	},

	async scheduled(_controller, _env, _ctx): Promise<void> {},
} satisfies ExportedHandler<Env>;
