// Rules every API route shares (docs/PLAN.md §6, Compliance rules and
// Serving): headers, GET/HEAD only, the JSON error shape, absolute URIs and
// omitted empty fields. Handlers read D1 only; nothing here makes an
// outbound request.

import { z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";

/** Hono environment of the API: the Worker's bindings. */
export type ApiEnv = { Bindings: Env };

/** §6 Serving. No s-maxage or must-revalidate, which would switch stale-if-error off. */
export const CACHE_CONTROL = "public, max-age=60, stale-if-error=86400";

/**
 * Cache-Control of a 5xx response. Workers Cache must not store an error in
 * place of the last good copy, so stale-if-error can serve that copy (§8).
 */
export const ERROR_CACHE_CONTROL = "no-store";

export const ALLOWED_METHODS = ["GET", "HEAD"] as const;

/** One error shape for every failure, with no upstream details. */
export const errorSchema = z
	.object({
		error: z.object({
			status: z.int().openapi({ example: 405 }),
			code: z.string().openapi({ example: "method_not_allowed" }),
			message: z.string().openapi({ example: "Only GET and HEAD are allowed." }),
		}),
	})
	.openapi("Error");

export type ErrorBody = z.infer<typeof errorSchema>;

/** The headers a 200 carries, documented on every route in openapi.json. */
export const okHeaders = z.object({
	"Cache-Control": z.string().openapi({ description: "How long a copy may be reused.", example: CACHE_CONTROL }),
	"Access-Control-Allow-Origin": z.string().openapi({ description: "Any site may read the response.", example: "*" }),
	ETag: z.string().openapi({
		description: "A hash of the body. Send it back in If-None-Match to get a 304 when nothing has changed.",
		example: '"8a54aa667bf43b2d6b5c82a80c240bbbb7f0a398"',
	}),
});

const errorContent = { "application/json": { schema: errorSchema } };

/**
 * The responses every route can give besides its own, documented on every
 * route in openapi.json. The 429 comes from Cloudflare's rate limiting rule
 * on the zone, set in the dashboard, with a body in the same error shape.
 */
export const SHARED_RESPONSES = {
	304: {
		description: "Not modified: the request's If-None-Match holds the current ETag, so the client's copy is still good. No body.",
		headers: okHeaders,
	},
	400: { description: "The request had a query string. No route takes one.", content: errorContent },
	405: { description: "The method was not GET or HEAD.", content: errorContent },
	429: {
		description: "Too many requests from one address in a short time. Cloudflare sends this before the request reaches the API. Wait a few seconds and try again.",
		content: errorContent,
	},
};

export type ErrorCode = "query_not_allowed" | "not_found" | "method_not_allowed" | "internal";

const ERROR_MESSAGES: Record<ErrorCode, [status: 400 | 404 | 405 | 500, message: string]> = {
	query_not_allowed: [400, "This API takes no query string. Remove everything from the ? on."],
	not_found: [404, "Not found."],
	method_not_allowed: [405, "Only GET and HEAD are allowed."],
	internal: [500, "The server could not read its data."],
};

/** The body of an error response in the shared shape. */
export function errorBody(code: ErrorCode): ErrorBody {
	const [status, message] = ERROR_MESSAGES[code];
	return { error: { status, code, message } };
}

/** A JSON error response in the shared shape. */
export function errorResponse(code: ErrorCode): Response {
	const body = errorBody(code);
	const status = body.error.status;
	const headers = new Headers({ "Content-Type": "application/json" });
	if (code === "method_not_allowed") headers.set("Allow", ALLOWED_METHODS.join(", "));
	return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Rejects every method but GET and HEAD, and any request with a query string,
 * then sets Cache-Control on whatever response the route or error handler
 * produced. No route takes a query parameter, and Workers Cache keys on the
 * query string, so `?x=1`, `?x=2` … would each miss the cache and read D1;
 * refusing them keeps one cached copy per path. CORS and the security headers
 * come from Hono's own middleware, registered before this in src/api/app.ts.
 */
export const shared: MiddlewareHandler<ApiEnv> = async (c, next) => {
	if (!(ALLOWED_METHODS as readonly string[]).includes(c.req.method)) {
		c.res = errorResponse("method_not_allowed");
	} else if (new URL(c.req.url).search !== "") {
		c.res = errorResponse("query_not_allowed");
	} else {
		await next();
	}
	c.res.headers.set("Cache-Control", c.res.status >= 500 ? ERROR_CACHE_CONTROL : CACHE_CONTROL);
};

/** A stored text value, or undefined (omitted from JSON) when it is null or "". */
export function present(value: string | null | undefined): string | undefined {
	return value === null || value === undefined || value.trim() === "" ? undefined : value;
}

/** An absolute URL on `base` (PUBLIC_URL or SITE_URL), whatever its trailing slash. */
export function absolute(base: string, path: string): string {
	return `${base.replace(/\/+$/, "")}${path}`;
}
