// The governance documents (docs/PLAN.md §4 Documents, §6): the archive
// reader, ingestDocuments(), the GitHub webhook and GET /api/v1/documents.
// The archive is the real one GitHub serves for the governance repository.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentError, isPublished, parseDocument, readArchive } from "../src/documents/archive";
import { archiveUrl, DOCUMENTS_CACHE_TAG, type DocumentsSummary, ingestDocuments } from "../src/documents/ingest";
import { verifySignature, WEBHOOK_PATH } from "../src/documents/webhook";
import worker from "../src/index";
import fixture from "./fixtures/governance/archive.json";

const ARCHIVE = Uint8Array.from(atob(fixture.base64), (c) => c.charCodeAt(0));
const COMMIT = fixture.commit;
const OTHER = "1".repeat(40);
const PUBLISHED = [
	"CODE_OF_CONDUCT.md",
	"CONTRIBUTING.md",
	"agreements/community/index.md",
	"agreements/dao/index.md",
	"agreements/dao/operating-agreement.md",
	"agreements/index.md",
	"index.md",
	"policies/index.md",
	"policies/metagovernance/amendment-policy.md",
	"policies/metagovernance/dispute-policy.md",
	"policies/metagovernance/general-circle-policy.md",
	"policies/metagovernance/index.md",
	"policies/metagovernance/proposal-policy.md",
	"policies/metagovernance/state/index.md",
	"policies/metagovernance/state/proposal-archive-template.md",
	"policies/metagovernance/state/repository-update-policy.md",
	"policies/metagovernance/voting-policy.md",
	"policies/operations/authority-delegation.md",
	"policies/operations/contributor-eligibility.md",
	"policies/operations/index.md",
	"policies/operations/resource-allocation.md",
	"policies/platforms/data-management.md",
	"policies/platforms/digital-infrastructure.md",
	"policies/platforms/hats/index.md",
	"policies/platforms/hats/role-advice-policy.md",
	"policies/platforms/index.md",
	"proposals/templates/metagovernance.md",
	"proposals/templates/protocol.md",
	"proposals/templates/treasury.md",
];

const SAVED_STATE = "SELECT documents_commit, documents_hash, documents_checked_at, documents_error, site_build_pending FROM sync_state";

/** A fetch that serves the fixture archive for any GitHub archive URL and answers the deploy hook with `hook`. */
function fakeFetch(hook = 200) {
	const calls: { url: string; method: string }[] = [];
	const fetch = async (input: string, init?: RequestInit) => {
		calls.push({ url: input, method: init?.method ?? "GET" });
		if (input.startsWith("https://github.com/")) return new Response(ARCHIVE);
		if (input === env.SITE_DEPLOY_HOOK) return Response.json({ success: hook === 200 }, { status: hook });
		return new Response("unexpected", { status: 500 });
	};
	return { fetch, calls };
}

function quietLog() {
	const lines: DocumentsSummary[] = [];
	return { log: (line: string) => lines.push(JSON.parse(line) as DocumentsSummary), lines };
}

async function resetDocuments() {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM documents"),
		env.DB.prepare(
			"UPDATE sync_state SET documents_commit = NULL, documents_hash = NULL, documents_checked_at = NULL, documents_error = NULL, site_build_pending = 0",
		),
	]);
}

describe("isPublished", () => {
	it("publishes the home page, agreements, policies, proposal templates and the two root guides", () => {
		for (const path of ["index.md", "CODE_OF_CONDUCT.md", "CONTRIBUTING.md", "agreements/dao/index.md", "policies/platforms/hats/role-advice-policy.md", "proposals/templates/treasury.md"]) {
			expect(isPublished(path), path).toBe(true);
		}
	});

	it("leaves out readme files, other root files, other proposal files and non-Markdown files", () => {
		for (const path of ["readme.md", "README.md", "policies/readme.md", "agreements/dao/README.md", "AGENTS.md", "GOVERNANCE.md", "proposals/index.md", "proposals/templates/x/y.md", "config.json", "policies/x.txt"]) {
			expect(isPublished(path), path).toBe(false);
		}
	});
});

describe("parseDocument", () => {
	it("splits the front matter from the body", () => {
		const doc = parseDocument("a.md", "---\ntitle: A\ndescription: About A\nshowHero: true\n---\n\nBody [x](b.md)\n");
		expect(doc).toEqual({ path: "a.md", title: "A", description: "About A", frontmatter: { title: "A", description: "About A", showHero: true }, body: "\nBody [x](b.md)\n" });
	});

	it("accepts CRLF line ends and a byte order mark, and omits an empty description", () => {
		const doc = parseDocument("a.md", "﻿---\r\ntitle: A\r\ndescription: ''\r\n---\r\nBody");
		expect(doc.title).toBe("A");
		expect(doc).not.toHaveProperty("description");
		expect(doc.body).toBe("Body");
	});

	it("rejects a document without front matter, without a title, or with front matter that is not a mapping", () => {
		expect(() => parseDocument("a.md", "# A\n")).toThrow(DocumentError);
		expect(() => parseDocument("a.md", "---\ndescription: x\n---\n")).toThrow(/no title/);
		expect(() => parseDocument("a.md", "---\n- a\n---\n")).toThrow(/not a mapping/);
		expect(() => parseDocument("a.md", "---\ntitle: [\n---\n")).toThrow(/not valid YAML/);
	});
});

describe("readArchive", () => {
	it("reads the commit and the published documents of the real archive", async () => {
		const set = await readArchive(ARCHIVE, "main");
		expect(set.commit).toBe(COMMIT);
		expect(set.documents.map((d) => d.path)).toEqual(PUBLISHED);
		const voting = set.documents.find((d) => d.path === "policies/metagovernance/voting-policy.md");
		expect(voting?.title).toBe("Voting Policy");
		expect(voting?.body.startsWith("\n")).toBe(true);
		expect(voting?.body).not.toContain("title: Voting Policy");
	});

	it("rejects bytes that are not an archive", async () => {
		await expect(readArchive(new TextEncoder().encode("not a tarball"), "main")).rejects.toThrow(DocumentError);
	});
});

describe("archiveUrl", () => {
	it("uses GitHub's source-archive URLs for a branch and for a commit", () => {
		expect(archiveUrl("superbenefit/governance", "main")).toBe("https://github.com/superbenefit/governance/archive/refs/heads/main.tar.gz");
		expect(archiveUrl("superbenefit/governance", COMMIT)).toBe(`https://github.com/superbenefit/governance/archive/${COMMIT}.tar.gz`);
	});
});

describe("ingestDocuments", () => {
	beforeEach(resetDocuments);
	afterEach(resetDocuments);

	it("stores the set, purges the cached responses and requests one site build", async () => {
		const { fetch, calls } = fakeFetch();
		const { log, lines } = quietLog();
		const purge = vi.fn(async () => ({ success: true, errors: [] }));
		const summary = await ingestDocuments(env, { ref: COMMIT, fetch, log, purge, now: () => 1000 });

		expect(summary).toMatchObject({ event: "documents", outcome: "updated", ref: COMMIT, commit: COMMIT, documents: PUBLISHED.length, site_build: "requested", error: null });
		expect(lines).toHaveLength(1);
		expect(calls).toEqual([
			{ url: archiveUrl(env.GOVERNANCE_REPO, COMMIT), method: "GET" },
			{ url: env.SITE_DEPLOY_HOOK, method: "POST" },
		]);
		expect(purge).toHaveBeenCalledWith([DOCUMENTS_CACHE_TAG]);
		const { results } = await env.DB.prepare("SELECT path, title, frontmatter FROM documents ORDER BY path").all<{ path: string; title: string; frontmatter: string }>();
		expect(results.map((r) => r.path)).toEqual(PUBLISHED);
		expect(JSON.parse(results.find((r) => r.path === "index.md")!.frontmatter)).toMatchObject({ title: "SuperBenefit Governance", showHero: true });
		expect(await env.DB.prepare(SAVED_STATE).first()).toMatchObject({ documents_commit: COMMIT, documents_checked_at: 1000, documents_error: null, site_build_pending: 0 });
	});

	it("changes nothing and requests no build when the set is the same", async () => {
		await ingestDocuments(env, { ref: COMMIT, fetch: fakeFetch().fetch, log: quietLog().log });
		const { fetch, calls } = fakeFetch();
		const purge = vi.fn(async () => ({ success: true, errors: [] }));
		const summary = await ingestDocuments(env, { fetch, log: quietLog().log, purge, now: () => 2000 });
		expect(summary).toMatchObject({ outcome: "unchanged", ref: "main", commit: COMMIT, site_build: null, error: null });
		expect(calls.map((c) => c.method)).toEqual(["GET"]);
		expect(purge).not.toHaveBeenCalled();
		expect(await env.DB.prepare(SAVED_STATE).first()).toMatchObject({ documents_checked_at: 2000, site_build_pending: 0 });
	});

	it("keeps asking for the site build until the deploy hook accepts it", async () => {
		const first = await ingestDocuments(env, { ref: COMMIT, fetch: fakeFetch(503).fetch, log: quietLog().log });
		expect(first).toMatchObject({ outcome: "updated", site_build: "failed", error: expect.stringMatching(/deploy hook/) });
		expect(await env.DB.prepare(SAVED_STATE).first()).toMatchObject({ site_build_pending: 1, documents_error: expect.stringMatching(/deploy hook/) });

		const second = await ingestDocuments(env, { ref: COMMIT, fetch: fakeFetch().fetch, log: quietLog().log });
		expect(second).toMatchObject({ outcome: "unchanged", site_build: "requested", error: null });
		expect(await env.DB.prepare(SAVED_STATE).first()).toMatchObject({ site_build_pending: 0, documents_error: null });
	});

	it("keeps the last good set and records the error when the archive cannot be loaded", async () => {
		await ingestDocuments(env, { ref: COMMIT, fetch: fakeFetch().fetch, log: quietLog().log });
		const { log, lines } = quietLog();
		const summary = await ingestDocuments(env, { ref: OTHER, fetch: async () => new Response("missing", { status: 404 }), log, now: () => 3000 });
		expect(summary).toMatchObject({ outcome: "failed", commit: null, site_build: null, error: expect.stringMatching(/HTTP 404/) });
		expect(lines).toHaveLength(1);
		expect(await env.DB.prepare("SELECT count(*) AS n FROM documents").first()).toEqual({ n: PUBLISHED.length });
		expect(await env.DB.prepare(SAVED_STATE).first()).toMatchObject({ documents_commit: COMMIT, documents_checked_at: 3000, documents_error: expect.stringMatching(/HTTP 404/) });
	});
});

async function sign(body: string, secret = env.GITHUB_WEBHOOK_SECRET): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
	return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function deliver(event: string, payload: unknown, signature?: string): Promise<Response> {
	const body = JSON.stringify(payload);
	const request = new Request(`https://example.com${WEBHOOK_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-GitHub-Event": event, "X-Hub-Signature-256": signature ?? (await sign(body)) },
		body,
	}) as Request<unknown, IncomingRequestCfProperties>;
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe("POST /api/v1/hooks/github", () => {
	const repository = { full_name: "superbenefit/governance" };
	let fetchSpy: ReturnType<typeof vi.spyOn>;
	let logSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(async () => {
		await resetDocuments();
		const { fetch } = fakeFetch();
		fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => fetch(input instanceof Request ? input.url : String(input)));
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(async () => {
		fetchSpy.mockRestore();
		logSpy.mockRestore();
		await resetDocuments();
	});

	it("verifies GitHub's HMAC-SHA256 signature", async () => {
		const body = new TextEncoder().encode("{}");
		expect(await verifySignature("s", body, await sign("{}", "s"))).toBe(true);
		expect(await verifySignature("s", body, await sign("{}", "t"))).toBe(false);
		expect(await verifySignature("s", body, null)).toBe(false);
		expect(await verifySignature("", body, `sha256=${"0".repeat(64)}`)).toBe(false);
	});

	it("loads the pushed commit of main after answering 202", async () => {
		const response = await deliver("push", { ref: "refs/heads/main", after: COMMIT, deleted: false, repository });
		expect(response.status).toBe(202);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(fetchSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toContain(archiveUrl(env.GOVERNANCE_REPO, COMMIT));
		expect(await env.DB.prepare("SELECT documents_commit FROM sync_state").first()).toEqual({ documents_commit: COMMIT });
	});

	it("loads main on the ping GitHub sends when the webhook is created", async () => {
		expect((await deliver("ping", { zen: "Keep it logically awesome.", repository })).status).toBe(202);
		expect(fetchSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toContain(archiveUrl(env.GOVERNANCE_REPO, "main"));
	});

	it("ignores other branches, other repositories, deleted branches and other events", async () => {
		const cases: [string, unknown][] = [
			["push", { ref: "refs/heads/feature", after: COMMIT, repository }],
			["push", { ref: "refs/heads/main", after: COMMIT, repository: { full_name: "someone/else" } }],
			["push", { ref: "refs/heads/main", after: "0".repeat(40), deleted: true, repository }],
			["issues", { action: "opened", repository }],
		];
		for (const [event, payload] of cases) expect((await deliver(event, payload)).status, event).toBe(204);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("refuses a delivery with a wrong signature and any method but POST", async () => {
		expect((await deliver("push", { ref: "refs/heads/main", after: COMMIT, repository }, await sign("other"))).status).toBe(401);
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request(`https://example.com${WEBHOOK_PATH}`) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(405);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("GET /api/v1/documents", () => {
	beforeEach(resetDocuments);
	afterEach(resetDocuments);

	async function get(): Promise<{ response: Response; body: Record<string, unknown> }> {
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request("https://example.com/api/v1/documents") as Request<unknown, IncomingRequestCfProperties>, env, ctx);
		await waitOnExecutionContext(ctx);
		return { response, body: (await response.json()) as Record<string, unknown> };
	}

	it("is empty, with no commit, before the first load", async () => {
		const { response, body } = await get();
		expect(response.status).toBe(200);
		expect(body).toEqual({ "@context": "https://www.daostar.org/schemas", repository: "https://github.com/superbenefit/governance", documents: [] });
	});

	it("serves the loaded set with its commit, tagged for purging", async () => {
		await ingestDocuments(env, { ref: COMMIT, fetch: fakeFetch().fetch, log: quietLog().log });
		const { response, body } = await get();
		expect(response.headers.get("Cache-Tag")).toBe(DOCUMENTS_CACHE_TAG);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, stale-if-error=86400");
		expect(body.commit).toBe(COMMIT);
		const documents = body.documents as { path: string; title: string; description?: string; frontmatter: Record<string, unknown>; body: string }[];
		expect(documents.map((d) => d.path)).toEqual(PUBLISHED);
		const home = documents.find((d) => d.path === "index.md")!;
		expect(home).toMatchObject({ title: "SuperBenefit Governance", frontmatter: { showHero: true } });
		expect(home.body).toContain("## Understanding Our Governance Documentation");
	});
});
