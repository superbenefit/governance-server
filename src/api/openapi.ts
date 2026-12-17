// GET /api/v1/openapi.json (docs/PLAN.md §6, Serving): the OpenAPI document of
// the API. It is generated at build time by `npm run openapi`
// (scripts/openapi.mjs), committed as openapi.json at the repository root,
// and bundled into the Worker as a static module, so serving it reads no D1
// and costs nothing. CI regenerates it and fails when the committed file
// differs.

import { createRoute, type OpenAPIHono, type RouteHandler, z } from "@hono/zod-openapi";
import committed from "../../openapi.json";
import { type ApiEnv, okHeaders, SHARED_RESPONSES } from "./http";

/** The groups the reference page lists the routes under, as DAOIP-2 and docs/PLAN.md §6 divide them. */
export const TAGS = {
	DAOIP2: "DAOIP-2 documents",
	EXTENSIONS: "Extensions",
} as const;

/** The document's top level; the paths and components come from the registered routes. */
export const OPENAPI_CONFIG = {
	openapi: "3.1.0",
	info: {
		title: "SuperBenefit Governance API",
		version: "1",
		description:
			"Read-only data about SuperBenefit DAO (sb.dao.eth), synced from Ethereum mainnet and published in the DAOIP-2 format. " +
			"Start at GET /api/v1/dao, which links to the other documents. Only GET and HEAD are allowed. " +
			"Every response except a server error carries Cache-Control: public, max-age=60, stale-if-error=86400.",
	},
	tags: [
		{ name: TAGS.DAOIP2, description: "The documents the DAOIP-2 standard defines. GET /api/v1/dao links to the others." },
		{ name: TAGS.EXTENSIONS, description: "More data this API publishes beyond DAOIP-2. The standard allows these as extensions, and fields marked Extension are additions of this kind." },
	],
};

export const openapiRoute = createRoute({
	method: "get",
	path: "/api/v1/openapi.json",
	summary: "OpenAPI document",
	description: "The OpenAPI description of this API, which this reference page is built from.",
	tags: [TAGS.EXTENSIONS],
	responses: {
		200: {
			description: "The OpenAPI document, generated from the route definitions at build time.",
			headers: okHeaders,
			content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
		},
		...SHARED_RESPONSES,
	},
});

/** The OpenAPI document of `app`'s registered routes. */
export function openapiDocument(app: OpenAPIHono<ApiEnv>): unknown {
	return app.getOpenAPI31Document(OPENAPI_CONFIG);
}

/** The committed file's bytes: two-space JSON and a final newline. */
export function serializeOpenapi(document: unknown): string {
	return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * The committed file as served. The generator wrote it with serializeOpenapi,
 * and parsing and serializing again gives the same bytes back.
 */
export const OPENAPI_TEXT = serializeOpenapi(committed);

/**
 * Sends the committed bytes as they are. c.json would serialize again; the
 * text is already the JSON the route declares, so the typed response is cast.
 */
export const openapiHandler: RouteHandler<typeof openapiRoute, ApiEnv> = (c) =>
	c.body(OPENAPI_TEXT, 200, { "Content-Type": "application/json" }) as unknown as ReturnType<RouteHandler<typeof openapiRoute, ApiEnv>>;
