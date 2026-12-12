// The governance document (#19): GET /api/v1/governance.md against the real
// history rebuilt into D1, with the plugins' metadata seeded so the bodies
// carry their names and slugs (GCP, CELL, SBP).

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAddress } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { duration, escapeMarkdown, governanceOf, percent, tokens } from "../src/api/governance";
import { CACHE_CONTROL } from "../src/api/http";
import worker from "../src/index";
import { rebuild } from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const DAO_CID = "QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const CELL = "0xebfe24114b17c662181447ae7176063c09148bf7";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const ADMIN_ONE = "0x042711077275b356e979f0a39f3be2c3adc2a0f7";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const PLUGIN_METADATA: Record<string, { name: string; processKey: string }> = {
	[GCP]: { name: "General Circle", processKey: "GCP" },
	[CELL]: { name: "Operational Governance", processKey: "CELL" },
	[SBP]: { name: "Community Governance", processKey: "SBP" },
};

async function request(path: string, init?: RequestInit, bindings: Env = env): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function markdown(): Promise<string> {
	return (await request("/api/v1/governance.md")).text();
}

/** The text of one `### ` section, up to the next heading of level 2 or 3. */
function section(doc: string, heading: string): string {
	const start = doc.indexOf(`### ${heading}`);
	expect(start, heading).toBeGreaterThanOrEqual(0);
	const rest = doc.slice(start + 4);
	const end = rest.search(/^#{2,3} /m);
	return end < 0 ? rest : rest.slice(0, end);
}

/** Loads the real history, rebuilds once to learn the plugins' metadata CIDs, seeds that metadata and rebuilds again. */
async function seed() {
	const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 0 });
	const events = decodeTimed((history.logs as RawLog[]).map(timed));
	const db = env.DB;
	await db.batch([
		db.prepare("DELETE FROM events"),
		...events.map((e) =>
			db
				.prepare("INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(e.block, e.time, e.log_index, e.tx, e.address, e.name, e.args, e.topics, e.data),
		),
		db.prepare("DELETE FROM metadata"),
		db
			.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)")
			.bind(DAO_CID, JSON.stringify({ name: "SuperBenefit", description: "A purpose-aligned network", links: [] }), SYNCED_AT),
	]);
	await rebuild(db);
	const { results } = await db.prepare("SELECT address, metadata_cid FROM plugins WHERE metadata_cid IS NOT NULL").all<{ address: string; metadata_cid: string }>();
	await db.batch(
		results
			.filter((r) => PLUGIN_METADATA[r.address])
			.map((r) =>
				db
					.prepare("INSERT OR REPLACE INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)")
					.bind(r.metadata_cid, JSON.stringify({ ...PLUGIN_METADATA[r.address], description: "", links: [] }), SYNCED_AT),
			),
	);
	await rebuild(db);
	await db.prepare("UPDATE sync_state SET cursor_block = ?, last_run_at = ?").bind(LAST, SYNCED_AT).run();
}

/** env with DB wrapped to count the statements the handler prepares. */
function counting(): { bindings: Env; prepared: string[] } {
	const prepared: string[] = [];
	const db = env.DB;
	const DB = new Proxy(db, {
		get(target, key) {
			if (key === "prepare") {
				return (sql: string) => {
					prepared.push(sql);
					return target.prepare(sql);
				};
			}
			const value = Reflect.get(target, key) as unknown;
			return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		},
	});
	return { bindings: { ...env, DB }, prepared };
}

beforeAll(seed);
afterEach(() => vi.restoreAllMocks());

describe("GET /api/v1/governance.md", () => {
	it("is text/markdown with the shared Cache-Control, and HEAD has no body", async () => {
		const response = await request("/api/v1/governance.md");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^text\/markdown\b/);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(await response.text()).toMatch(/^# SuperBenefit governance\n/);
		const head = await request("/api/v1/governance.md", { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("Content-Type")).toMatch(/^text\/markdown\b/);
		expect(head.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(await head.text()).toBe("");
	});

	it("is the route governanceURI in /api/v1/dao points to", async () => {
		const dao = JSON.parse(await (await request("/api/v1/dao")).text()) as { governanceURI: string };
		const uri = new URL(dao.governanceURI);
		expect(uri.origin).toBe(new URL(env.PUBLIC_URL).origin);
		expect(uri.pathname).toBe("/api/v1/governance.md");
		const response = await request(uri.pathname);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^text\/markdown\b/);
	});

	it("lists each installed body, in prepare order, with its members count", async () => {
		const doc = await markdown();
		const headings = [...doc.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
		expect(headings).toEqual(["ADMIN", "General Circle (GCP)", "Operational Governance (CELL)", "Community Governance (SBP)"]);
		expect(section(doc, "ADMIN")).toContain("Members: **2** admins.");
		expect(section(doc, "Community Governance")).toContain("Members: **57** token holders");
		expect(doc).toContain("Who can do what in the DAO `0x652Bfd63FE50Ea2F6D0163a7FAF1E8f21C2870CD` on Ethereum mainnet.");
		expect(doc).not.toMatch(/as of|synced/);
	});

	it("shows GCP's minApprovals 3 and its 6 signers", async () => {
		const gcp = section(await markdown(), "General Circle (GCP)");
		expect(gcp).toContain("Approvals needed: **3** of **6** signers.");
		expect(gcp).toContain("Only its signers can create proposals.");
		expect(section(await markdown(), "Operational Governance")).toContain("Approvals needed: **2** of **2** signers.");
	});

	it("renders the token voting settings in plain language", async () => {
		const sbp = section(await markdown(), "Community Governance (SBP)");
		expect(sbp).toContain("Voting mode: vote replacement");
		expect(sbp).toContain("more than **50%** of the votes cast");
		expect(sbp).toContain("Minimum participation: **10%**");
		expect(sbp).toContain("Minimum voting period: **14 days**");
		expect(sbp).toContain("**10,000** tokens");
		expect(sbp).toContain("Proposals execute through the DAO (SuperBenefit) (call).");
	});

	it('writes an ANY_ADDR grant of EXECUTE_PROPOSAL with the word "anyone", not the address', async () => {
		const doc = await markdown();
		expect(doc).not.toMatch(/0xffffffffffffffffffffffffffffffffffffffff/i);
		expect(doc).not.toContain("ANY_ADDR");
		for (const [heading, name] of [
			["General Circle (GCP)", "General Circle"],
			["Operational Governance (CELL)", "Operational Governance"],
			["Community Governance (SBP)", "Community Governance"],
		] as const) {
			expect(section(doc, heading)).toContain(
				`- Anyone can execute proposals of **${name}** once they have passed. (\`EXECUTE_PROPOSAL_PERMISSION\`)`,
			);
		}
		// The admins act alone, each by address.
		expect(section(doc, "ADMIN")).toContain(`- \`${getAddress(ADMIN_ONE)}\` can create and execute proposals through **ADMIN** alone, with no vote.`);
	});

	it("states that SBP's execute permission's condition currently allows only setMetadata", async () => {
		const sbp = section(await markdown(), "Community Governance (SBP)");
		const line = sbp.split("\n").find((l) => l.includes("(`EXECUTE_PERMISSION`)"));
		expect(line).toBe(
			`- **Community Governance** can execute any action as the DAO (SuperBenefit), but only what condition \`${getAddress(CONDITION)}\` currently allows: calling \`setMetadata\` on the DAO (SuperBenefit). (\`EXECUTE_PERMISSION\`)`,
		);
		// The plugin's own proposal-creation condition is named, with its rules untracked.
		expect(sbp).toMatch(/Anyone can create proposals in \*\*Community Governance\*\*, if condition `0x[0-9a-fA-F]{40}` allows it/);
		expect(sbp).toContain("mint new tokens of **Community Governance token**");
	});

	it("lists the grants that involve no body, such as MANAGE_SELECTORS on the condition", async () => {
		const doc = await markdown();
		const others = doc.slice(doc.indexOf("## Other permissions"), doc.indexOf("## Agreements and policies"));
		expect(others).toContain(`The DAO (SuperBenefit) can change which calls \`${getAddress(CONDITION)}\` allows. (\`MANAGE_SELECTORS_PERMISSION\`)`);
		expect(others).toContain("can grant and revoke any permission on the DAO (SuperBenefit). (`ROOT_PERMISSION`)");
		// Every current grant appears exactly once in the document.
		const { results } = await env.DB.prepare("SELECT count(*) AS n FROM permissions").all<{ n: number }>();
		expect([...doc.matchAll(/^- .* \(`[A-Z_]+_PERMISSION`\)$/gm)].length).toBe(results[0]?.n);
	});

	it("ends with links starting with SITE_URL to the agreements and the policies", async () => {
		const doc = await markdown();
		const links = [...doc.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map((m) => ({ text: m[1], url: m[2] }));
		expect(links).toContainEqual({ text: "Agreements", url: `${env.SITE_URL}/agreements/` });
		expect(links).toContainEqual({ text: "Policies", url: `${env.SITE_URL}/policies/` });
		for (const url of [`${env.SITE_URL}/agreements/`, `${env.SITE_URL}/policies/`]) expect(url.startsWith(env.SITE_URL)).toBe(true);
		expect(doc.indexOf("## Agreements and policies")).toBeGreaterThan(doc.lastIndexOf("### "));
	});

	it("issues at most two D1 queries and answers a D1 failure with the shared 500", async () => {
		const { bindings, prepared } = counting();
		expect((await request("/api/v1/governance.md", undefined, bindings)).status).toBe(200);
		expect(prepared.length).toBeGreaterThan(0);
		expect(prepared.length).toBeLessThanOrEqual(2);

		vi.spyOn(console, "error").mockImplementation(() => {});
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			throw new Error("network is down");
		});
		const broken = { ...env, DB: { prepare() { throw new Error("D1_ERROR: secret upstream detail"); } } as unknown as D1Database };
		const response = await request("/api/v1/governance.md", undefined, broken);
		expect(response.status).toBe(500);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).not.toContain("secret");
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("governanceOf", () => {
	const nullRow = { dao_name: null, member_count: null, address: null, kind: null, build: null, slug: null, name: null, settings: null, supported: null, installed_block: null, helpers: null };

	it("still has a title and the site links before the first sync, with a trailing slash on SITE_URL", () => {
		const doc = governanceOf([nullRow], [], { PUBLIC_URL: env.PUBLIC_URL, SITE_URL: `${env.SITE_URL}/` });
		expect(doc).toContain("# DAO governance");
		expect(doc).toContain("No governance body is installed.");
		expect(doc).toContain(`[Agreements](${env.SITE_URL}/agreements/)`);
		expect(doc).toContain(`[Policies](${env.SITE_URL}/policies/)`);
		expect(doc).not.toContain("## Other permissions");
	});

	it("escapes Markdown in names from metadata and notes an unsupported body", () => {
		const row = {
			...nullRow,
			dao_name: "Evil *DAO*",
			member_count: 0,
			address: "0x1111111111111111111111111111111111111111",
			kind: "unknown",
			name: "[click](https://x)\n# h",
			supported: 0,
			installed_block: 5,
			helpers: "[]",
		};
		const doc = governanceOf([row], [], env);
		expect(doc).toContain("# Evil \\*DAO\\* governance");
		expect(doc).toContain("### \\[click\\](https://x) \\# h");
		expect(doc).toContain("its settings and members are not tracked");
		expect(doc).toContain("Permissions: none.");
	});

	it("formats ratios, durations and token amounts", () => {
		expect(percent("500000")).toBe("50%");
		expect(percent("125")).toBe("0.01%");
		expect(percent("333333")).toBe("33.33%");
		expect(percent("x")).toBeUndefined();
		expect(duration("1209600")).toBe("14 days");
		expect(duration("90061")).toBe("1 day 1 hour 1 minute 1 second");
		expect(duration("0")).toBe("0 seconds");
		expect(tokens("10000000000000000000000")).toBe("10,000");
		expect(tokens("1500000000000000000")).toBe("1.5");
		expect(escapeMarkdown("a_b|c")).toBe("a\\_b\\|c");
		expect(getAddress(DAO_ADDRESS)).toBe("0x652Bfd63FE50Ea2F6D0163a7FAF1E8f21C2870CD");
	});
});
