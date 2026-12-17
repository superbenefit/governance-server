// Worker entry point (docs/PLAN.md §6): the read-only API, the governance
// repository's webhook, and the cron: the chain sync and the documents check.

import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { activityHandler, activityRoute } from "./api/activity";
import { bodiesHandler, bodiesRoute } from "./api/bodies";
import { contractsHandler, contractsRoute } from "./api/contracts";
import { daoHandler, daoRoute } from "./api/dao";
import { documentsHandler, documentsRoute } from "./api/documents";
import { governanceHandler, governanceRoute } from "./api/governance";
import { ALLOWED_METHODS, type ApiEnv, errorResponse, shared } from "./api/http";
import { membersHandler, membersRoute } from "./api/members";
import { openapiHandler, openapiRoute } from "./api/openapi";
import { proposalHandler, proposalHook, proposalRoute, proposalsHandler, proposalsRoute } from "./api/proposals";
import { REFERENCE_PATH, REFERENCE_REDIRECTS, referenceHandler, referenceRedirect } from "./api/reference";
import { statusHandler, statusRoute } from "./api/status";
import { ingestDocuments } from "./documents/ingest";
import { handleWebhook, WEBHOOK_PATH } from "./documents/webhook";
import { sync } from "./sync/sync";

/**
 * The API. Handlers read D1 only, so a request never causes an upstream call.
 * Middleware runs in this order, and each sets its headers on every response,
 * errors included:
 * - Hono's secureHeaders: the standard security headers. Cross-Origin-Resource-Policy
 *   is cross-origin because this is a public API that other sites may read.
 * - Hono's cors: `Access-Control-Allow-Origin: *` without credentials, and the
 *   answer to a browser's OPTIONS preflight, which allows GET and HEAD only.
 * - `shared`: GET/HEAD only, no query string, then Cache-Control.
 * HEAD is answered by the GET routes without a body.
 */
export const app = new OpenAPIHono<ApiEnv>();

app.use("*", secureHeaders({ crossOriginResourcePolicy: "cross-origin" }));
app.use("*", cors({ origin: "*", allowMethods: [...ALLOWED_METHODS] }));
app.use("*", shared);
app.openapi(daoRoute, daoHandler);
app.openapi(membersRoute, membersHandler);
app.openapi(proposalsRoute, proposalsHandler);
app.openapi(proposalRoute, proposalHandler, proposalHook);
app.openapi(activityRoute, activityHandler);
app.openapi(governanceRoute, governanceHandler);
app.openapi(documentsRoute, documentsHandler);
app.openapi(contractsRoute, contractsHandler);
app.openapi(bodiesRoute, bodiesHandler);
app.openapi(statusRoute, statusHandler);
app.openapi(openapiRoute, openapiHandler);
app.get(REFERENCE_PATH, referenceHandler);
for (const path of REFERENCE_REDIRECTS) app.get(path, referenceRedirect);
app.notFound(() => errorResponse("not_found"));
app.onError((error) => {
	// No upstream details in the response; the log has them.
	console.error(JSON.stringify({ event: "api_error", message: error instanceof Error ? error.message : String(error) }));
	return errorResponse("internal");
});

export default {
	fetch(request, env, ctx): Promise<Response> {
		// The webhook is the one route that takes a POST, so it bypasses the app.
		if (new URL(request.url).pathname === WEBHOOK_PATH) return handleWebhook(request, env, ctx);
		return Promise.resolve(app.fetch(request, env, ctx));
	},

	// §4: each cron tick runs one sync() and, alongside it, one documents
	// check, the fallback for a missed webhook delivery. They write different
	// sync_state columns. Neither throws; each records its failures in
	// sync_state and its log line.
	async scheduled(_controller, env, ctx): Promise<void> {
		await Promise.all([sync(env), ingestDocuments(env, { purge: (tags) => ctx.cache?.purge({ tags }) ?? Promise.resolve() })]);
	},
} satisfies ExportedHandler<Env>;
