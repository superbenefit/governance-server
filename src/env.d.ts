// Secrets the Worker runs without. `wrangler types` generates only the ones in
// `secrets.required` (wrangler.jsonc), so these are declared here, as optional.

interface Env {
	/** The secret of the webhooks on the cells' own governance repositories. Without it, the cron still loads them. */
	CELL_WEBHOOK_SECRET?: string;
	/** JSON object of cell slug to the Workers Builds deploy hook of that cell's site. */
	CELL_DEPLOY_HOOKS?: string;
}
