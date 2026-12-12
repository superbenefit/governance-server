/// <reference types="vite/client" />

// The OpenAPI document (#20, docs/PLAN.md §6 Serving): GET /api/v1/openapi.json
// serves the committed openapi.json byte for byte, from a static module and
// without D1, and the committed file is what the routes generate today.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CACHE_CONTROL } from "../src/api/http";
import { OPENAPI_TEXT, openapiDocument, serializeOpenapi } from "../src/api/openapi";
import worker, { app } from "../src/index";
import committed from "../openapi.json?raw";

/** The ten routes of §6. */
const ROUTES = [
	"/api/v1/dao",
	"/api/v1/members",
	"/api/v1/proposals",
	"/api/v1/activity",
	"/api/v1/contracts",
	"/api/v1/governance.md",
	"/api/v1/bodies",
	"/api/v1/status",
	"/api/v1/documents",
	"/api/v1/proposals/{slug}",
	"/api/v1/openapi.json",
];

/** env whose DB throws on any use, recording the attempt. */
function noDb(): { bindings: Env; used: string[] } {
	const used: string[] = [];
	const DB = new Proxy(env.DB, {
		get(_target, key) {
			used.push(String(key));
			throw new Error(`D1 used: ${String(key)}`);
		},
	});
	return { bindings: { ...env, DB }, used };
}

async function request(path: string, method = "GET", bindings: Env = env): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`, { method }) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe("GET /api/v1/openapi.json", () => {
	it("returns the committed file byte for byte", async () => {
		const response = await request("/api/v1/openapi.json");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect(bytes).toEqual(new TextEncoder().encode(committed));
		expect(OPENAPI_TEXT).toBe(committed);
	});

	it("makes no D1 query", async () => {
		const { bindings, used } = noDb();
		const response = await request("/api/v1/openapi.json", "GET", bindings);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(committed);
		expect(used).toEqual([]);
		// The same guard does catch a route that reads D1.
		const dao = await request("/api/v1/dao", "GET", bindings);
		expect(dao.status).toBe(500);
		expect(used.length).toBeGreaterThan(0);
	});

	it("answers HEAD with no body and other methods with 405", async () => {
		const head = await request("/api/v1/openapi.json", "HEAD");
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		const post = await request("/api/v1/openapi.json", "POST");
		expect(post.status).toBe(405);
	});

	it("describes all eleven §6 routes, each as GET", () => {
		const document = JSON.parse(committed) as { openapi: string; paths: Record<string, Record<string, unknown>> };
		expect(document.openapi).toBe("3.1.0");
		expect(Object.keys(document.paths).sort()).toEqual([...ROUTES].sort());
		for (const route of ROUTES) expect(Object.keys(document.paths[route] ?? {}), route).toEqual(["get"]);
		const governance = document.paths["/api/v1/governance.md"]?.get as { responses: Record<string, { content: Record<string, unknown> }> };
		expect(Object.keys(governance.responses["200"]?.content ?? {})).toEqual(["text/markdown"]);
	});
});

describe("openapi.json is up to date", () => {
	it("equals the document the registered routes generate (run `npm run openapi` when this fails)", () => {
		expect(serializeOpenapi(openapiDocument(app))).toBe(committed);
	});
});
