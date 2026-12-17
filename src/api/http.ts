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
 * First middleware: rejects every method but GET and HEAD, and any request
 * with a query string, then sets the shared headers on whatever response the
 * route or error handler produced. No route takes a query parameter, and
 * Workers Cache keys on the query string, so `?x=1`, `?x=2` … would each miss
 * the cache and read D1; refusing them keeps one cached copy per path.
 * CORS is `*` without credentials, so no Access-Control-Allow-Credentials.
 */
export const shared: MiddlewareHandler<ApiEnv> = async (c, next) => {
	if (!(ALLOWED_METHODS as readonly string[]).includes(c.req.method)) {
		c.res = errorResponse("method_not_allowed");
	} else if (new URL(c.req.url).search !== "") {
		c.res = errorResponse("query_not_allowed");
	} else {
		await next();
	}
	const headers = c.res.headers;
	headers.set("Cache-Control", c.res.status >= 500 ? ERROR_CACHE_CONTROL : CACHE_CONTROL);
	headers.set("Access-Control-Allow-Origin", "*");
	headers.delete("Access-Control-Allow-Credentials");
};

/** A stored text value, or undefined (omitted from JSON) when it is null or "". */
export function present(value: string | null | undefined): string | undefined {
	return value === null || value === undefined || value.trim() === "" ? undefined : value;
}

/** An absolute URL on `base` (PUBLIC_URL or SITE_URL), whatever its trailing slash. */
export function absolute(base: string, path: string): string {
	return `${base.replace(/\/+$/, "")}${path}`;
}
