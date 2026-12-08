// Rules every API route shares (docs/PLAN.md §6, Compliance rules and
// Serving): headers, GET/HEAD only, the JSON error shape, `asOf`, absolute
// URIs and omitted empty fields. Handlers read D1 only; nothing here makes an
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

export type ErrorCode = "not_found" | "method_not_allowed" | "internal";

const ERROR_MESSAGES: Record<ErrorCode, [status: 404 | 405 | 500, message: string]> = {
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
 * First middleware: rejects every method but GET and HEAD, then sets the
 * shared headers on whatever response the route or error handler produced.
 * CORS is `*` without credentials, so no Access-Control-Allow-Credentials.
 */
export const shared: MiddlewareHandler<ApiEnv> = async (c, next) => {
	if (!(ALLOWED_METHODS as readonly string[]).includes(c.req.method)) {
		c.res = errorResponse("method_not_allowed");
	} else {
		await next();
	}
	const headers = c.res.headers;
	headers.set("Cache-Control", c.res.status >= 500 ? ERROR_CACHE_CONTROL : CACHE_CONTROL);
	headers.set("Access-Control-Allow-Origin", "*");
	headers.delete("Access-Control-Allow-Credentials");
};

/** The `asOf` extension of every document: the data's block and sync time. */
export const asOfSchema = z
	.object({
		block: z.int().optional().openapi({ description: "The finalized block the data has been synced to." }),
		time: z.int().optional().openapi({ description: "When the last successful sync finished, Unix seconds." }),
	})
	.openapi("AsOf", { description: "Both fields are omitted before the first sync." });

export type AsOf = z.infer<typeof asOfSchema>;

/** The sync_state columns a handler selects, aliased, for asOf(). */
export const AS_OF_COLUMNS = "s.cursor_block AS as_of_block, s.synced_at AS as_of_time";

export interface AsOfRow {
	as_of_block: number | null;
	as_of_time: number | null;
}

/** `asOf` from the sync_state columns; a missing value is omitted. */
export function asOf(row: AsOfRow | null): AsOf {
	return { block: row?.as_of_block ?? undefined, time: row?.as_of_time ?? undefined };
}

/** A stored text value, or undefined (omitted from JSON) when it is null or "". */
export function present(value: string | null | undefined): string | undefined {
	return value === null || value === undefined || value.trim() === "" ? undefined : value;
}

/** An absolute URL on `base` (PUBLIC_URL or SITE_URL), whatever its trailing slash. */
export function absolute(base: string, path: string): string {
	return `${base.replace(/\/+$/, "")}${path}`;
}
