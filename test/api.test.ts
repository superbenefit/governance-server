// Rules every route shares, and the answers when there is nothing to serve.
import { env, exports } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
import committed from "../openapi.json";
import { openapiDocument } from "../src/api/openapi";
import { app } from "../src/index";

const request = (path: string, init?: RequestInit) => exports.default.fetch(`https://governance.test/api/v1/${path}`, init);

test("only GET and HEAD without a query string are answered", async () => {
	expect((await request("dao", { method: "HEAD" })).status).toBe(200);
	const post = await request("dao", { method: "POST" });
	expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
	expect((await request("dao?x=1")).status).toBe(400);
});

test("a proposal that does not exist and a malformed slug are both a 404", async () => {
	for (const slug of ["GCP-99", "17-L", "GCP-01", "%27"]) expect((await request(`proposals/${slug}`)).status, slug).toBe(404);
});

test("when the database can't be read the answer is an uncached error without the cause, and the log has the cause", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	await env.DB.exec("DROP TABLE dao");
	const response = await request("dao");
	expect([response.status, response.headers.get("cache-control"), response.headers.get("access-control-allow-origin")]).toEqual([500, "no-store", "*"]);
	expect(await response.text()).not.toContain("no such table");
	expect(log.mock.calls.join()).toContain("no such table");
});

test("openapi.json is the document the routes give; run `npm run openapi` when it is not", () => {
	expect(JSON.parse(JSON.stringify(openapiDocument(app)))).toEqual(committed);
});
