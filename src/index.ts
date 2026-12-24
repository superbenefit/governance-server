// Worker entry point (docs/PLAN.md §6): the read-only API, the governance
// repository's webhook, and the cron: the chain sync, the documents check and
// the cells.

import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { etag, RETAINED_304_HEADERS } from "hono/etag";
import { secureHeaders } from "hono/secure-headers";
import { activityHandler, activityRoute } from "./api/activity";
import { bodiesHandler, bodiesRoute } from "./api/bodies";
import {
	cellDocumentsHandler,
	cellDocumentsRoute,
	cellFileSchemaHandler,
	cellFileSchemaRoute,
	cellHandler,
	cellHook,
	cellMemberOfHandler,
	cellMemberOfRoute,
	cellMembersHandler,
	cellMembersRoute,
	cellRoute,
	cellsHandler,
	cellsRoute,
} from "./api/cells";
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
import { refresh } from "./cells/refresh";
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
 * - Hono's etag: an ETag on every 200 (a hash of the body), and a 304 with no
 *   body when the request's If-None-Match already holds it. It runs inside
 *   `shared`, so a 304 still gets Cache-Control and the security headers. The
 *   CORS header is set before the route runs, so it is added to the headers
 *   a 304 keeps, as Hono's `retainedHeaders` option allows.
 * HEAD is answered by the GET routes without a body.
 */
export const app = new OpenAPIHono<ApiEnv>();

app.use("*", secureHeaders({ crossOriginResourcePolicy: "cross-origin" }));
app.use("*", cors({ origin: "*", allowMethods: [...ALLOWED_METHODS] }));
app.use("*", shared);
app.use("*", etag({ retainedHeaders: [...RETAINED_304_HEADERS, "access-control-allow-origin"] }));
app.openapi(daoRoute, daoHandler);
app.openapi(membersRoute, membersHandler);
app.openapi(proposalsRoute, proposalsHandler);
app.openapi(proposalRoute, proposalHandler, proposalHook);
app.openapi(activityRoute, activityHandler);
app.openapi(governanceRoute, governanceHandler);
app.openapi(documentsRoute, documentsHandler);
app.openapi(contractsRoute, contractsHandler);
app.openapi(bodiesRoute, bodiesHandler);
app.openapi(cellsRoute, cellsHandler);
// Before /cells/{slug}, which would take "schema.json" for a malformed slug.
app.openapi(cellFileSchemaRoute, cellFileSchemaHandler);
app.openapi(cellRoute, cellHandler, cellHook);
app.openapi(cellMembersRoute, cellMembersHandler, cellHook);
app.openapi(cellMemberOfRoute, cellMemberOfHandler, cellHook);
app.openapi(cellDocumentsRoute, cellDocumentsHandler, cellHook);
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

	// §4: each cron tick runs one sync(), then one refresh(): the documents
	// check, which is the fallback for a missed webhook delivery, and the
	// cells, whose list starts from the members sync() stored. Neither throws;
	// each records its failures in D1 and its log lines.
	async scheduled(_controller, env, ctx): Promise<void> {
		await sync(env);
		await refresh(env, { purge: (tags) => ctx.cache?.purge({ tags }) ?? Promise.resolve() });
	},
} satisfies ExportedHandler<Env>;
