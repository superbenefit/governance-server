// The governance documents: what is published, what a bad commit leaves alone,
// who can make the server load one, and when the sites are asked to rebuild.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, test, vi } from "vitest";
import type { DocumentsResponse } from "../src/api/documents";
import type { StatusResponse } from "../src/api/status";
import { refresh } from "../src/cells/refresh";
import worker from "../src/index";
import { ALPHA_HOOK, REPO, SITE_HOOK, World, address, alice, bob, cellFile, commitOf, file } from "./world";

const ALPHA = address("aa");
const OWN = "alpha-cell/governance";

let world: World;
beforeEach(() => {
	world = new World();
	world.safes.set(ALPHA, { owners: [alice], threshold: 1 });
	world.repos.set(REPO, { "index.md": file({ title: "Governance" }, "Hello — naïve."), "cells/alpha.md": cellFile("Alpha", ALPHA, { repo: OWN }) });
	world.repos.set(OWN, { "index.md": file({ title: "Alpha's governance" }) });
});

const load = () => refresh(env, { fetch: world.fetch, log: () => {} });
const edit = (repo: string, files: Record<string, string>) => world.repos.set(repo, { ...world.repos.get(repo), ...files });
const get = async <T>(path: string) => (await exports.default.fetch(`https://governance.test/api/v1/${path}`)).json<T>();
const documents = async (path = "documents") => (await get<DocumentsResponse>(path)).documents;
const status = async () => (await get<StatusResponse>("status")).status;

test("only the documents meant for readers are published, whatever the length of their path", async () => {
	const long = `policies/${"a-long-folder-name/".repeat(5)}voting.md`;
	edit(REPO, { [long]: file({ title: "Voting" }), "agreements/readme.md": "No front matter.", "drafts/idea.md": file({ title: "Idea" }), ".github/secret.md": file({ title: "Notes" }) });
	edit(OWN, { "policies/pay.md": file({ title: "Pay" }), "README.md": "A note.", ".github/notes.md": file({ title: "Notes" }) });
	await load();
	expect(await documents()).toMatchObject([{ path: "index.md", title: "Governance", body: "Hello — naïve." }, { path: long }]);
	expect((await documents("cells/alpha/documents")).map(({ path }) => path)).toEqual(["index.md", "policies/pay.md"]);
});

test.each([
	["a document without a title", () => edit(REPO, { "policies/new.md": file({ name: "New" }), "index.md": file({ title: "Changed" }) }), /policies\/new\.md: front matter has no title/],
	["no index page", () => world.repos.set(REPO, { "policies/new.md": file({ title: "New" }), "cells/alpha.md": cellFile("Alpha", ALPHA, { repo: OWN }) }), /no index\.md/],
	["no answer from GitHub", () => world.down.add("github.com"), /HTTP 503/],
])("a check that finds %s keeps the last good documents and says why, until a good one", async (_, breakIt, reason) => {
	await load();
	const [before, own, files] = [await documents(), await documents("cells/alpha/documents"), world.repos.get(REPO) ?? {}];

	breakIt();
	await load();
	expect([await documents(), await documents("cells/alpha/documents")]).toEqual([before, own]);
	expect((await status()).documents).toMatchObject({ commit: commitOf(files), error: expect.stringMatching(reason) });

	world.down.clear();
	world.repos.set(REPO, { ...files, "policies/fixed.md": file({ title: "Fixed" }) });
	await load();
	expect((await documents()).map(({ path }) => path)).toEqual(["index.md", "policies/fixed.md"]);
	expect((await status()).documents.error).toBeUndefined();
});

test("a cell's repository that breaks keeps its last good documents and leaves the DAO's alone", async () => {
	await load();
	edit(OWN, { "index.md": "No front matter." });
	edit(REPO, { "index.md": file({ title: "Changed" }) });
	await load();
	expect(await documents("cells/alpha/documents")).toMatchObject([{ title: "Alpha's governance" }]);
	expect(await documents()).toMatchObject([{ title: "Changed" }]);
	expect((await status()).cell_repositories.map(({ cell, error }) => [cell, error])).toEqual([
		[undefined, undefined],
		["alpha", "index.md: no front matter"],
	]);
});

test("the sites are asked to rebuild when what they show changes, and again when a request failed", async () => {
	const builds = async () => {
		world.builds.length = 0;
		await load();
		return world.builds;
	};
	expect(await builds()).toEqual([SITE_HOOK, ALPHA_HOOK]);
	expect(await builds()).toEqual([]);

	world.safes.set(ALPHA, { owners: [alice, bob], threshold: 1 });
	expect(await builds()).toEqual([SITE_HOOK, ALPHA_HOOK]);

	edit(REPO, { "policies/new.md": file({ title: "New" }) });
	world.down.add(SITE_HOOK);
	expect(await builds()).toEqual([]);
	const { error } = (await status()).documents;
	expect(error).toMatch(/deploy hook did not accept/);
	expect(error).not.toContain(SITE_HOOK);
	world.down.clear();
	expect(await builds()).toEqual([SITE_HOOK]);
	expect((await status()).documents.error).toBeUndefined();
});

/** Sends a delivery as GitHub does and waits for the load it starts. Returns the answer's status. */
async function deliver(secret: string, payload: Record<string, unknown>, { event = "push", sent = payload } = {}): Promise<number> {
	vi.stubGlobal("fetch", world.fetch);
	vi.spyOn(console, "log").mockImplementation(() => {});
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify(payload))));
	const signature = `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
	const request = new Request<unknown, IncomingRequestCfProperties>("https://governance.test/api/v1/hooks/github", { method: "POST", body: JSON.stringify(sent), headers: { "x-github-event": event, "x-hub-signature-256": signature } });
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response.status;
}
const push = (repo: string, after = "1".repeat(40), more: Record<string, unknown> = {}) => ({ ref: "refs/heads/main", after, repository: { full_name: repo }, ...more });
const [DAO_SECRET, CELL_SECRET] = ["test-secret", "cell-test-secret"];

test("a signed push loads the commit it names", async () => {
	const commit = "a".repeat(40);
	world.repos.set(`${REPO}@${commit}`, { "index.md": file({ title: "Pushed" }) });
	expect(await deliver(DAO_SECRET, push(REPO, commit))).toBe(202);
	expect(await documents()).toMatchObject([{ title: "Pushed" }]);
	expect((await status()).documents.commit).toBe(commit);
});

test("a delivery that isn't signed with the secret, or was changed after signing, loads nothing", async () => {
	expect(await deliver("guess", push(REPO))).toBe(401);
	expect(await deliver(DAO_SECRET, push(REPO), { sent: push(REPO, "2".repeat(40)) })).toBe(401);
	const unsigned = new Request<unknown, IncomingRequestCfProperties>("https://governance.test/api/v1/hooks/github", { method: "POST", body: JSON.stringify(push(REPO)), headers: { "x-github-event": "push" } });
	expect((await worker.fetch(unsigned, env, createExecutionContext())).status).toBe(401);
	expect(world.requests).toEqual([]);
});

test("a signed push to another branch or repository, or one that deletes main, is ignored", async () => {
	for (const payload of [push(REPO, undefined, { ref: "refs/heads/draft" }), push("someone/else"), push(REPO, "0".repeat(40), { deleted: true })]) expect(await deliver(DAO_SECRET, payload)).toBe(204);
	expect(world.requests).toEqual([]);
});

test("the cells' secret loads main of a repository that a cell names, and nothing else", async () => {
	await load();
	const forged = "f".repeat(40);
	for (const repo of [REPO, OWN]) world.repos.set(`${repo}@${forged}`, { "index.md": file({ title: "Forged" }) });
	edit(REPO, { "index.md": file({ title: "Changed" }) });
	edit(OWN, { "index.md": file({ title: "Alpha, changed" }) });

	expect(await deliver(CELL_SECRET, push(REPO, forged))).toBe(204);
	expect(await deliver(CELL_SECRET, push("someone/else", forged))).toBe(204);
	expect(await documents("cells/alpha/documents")).toMatchObject([{ title: "Alpha's governance" }]);

	expect(await deliver(CELL_SECRET, push(OWN, forged))).toBe(202);
	expect(await documents("cells/alpha/documents")).toMatchObject([{ title: "Alpha, changed" }]);
	expect(await documents()).toMatchObject([{ title: "Governance" }]);
});
