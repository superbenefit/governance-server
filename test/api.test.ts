// The DAOIP-2 API core (#16): GET /v1/dao and GET /v1/contracts against
// fixture rows in D1, and the rules every route shares.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAddress } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { contractsOf } from "../src/api/contracts";
import { daoDocumentOf } from "../src/api/dao";
import {
	CONTEXT,
	contractsDocument,
	DAO_CONTEXT,
	daoDocument,
	emptyFields,
	isChecksummedCaip10,
	RESERVED_DAO_FIELDS,
} from "../src/api/daoip2";
import { CACHE_CONTROL } from "../src/api/http";
import worker from "../src/index";
import { rebuild } from "../src/sync/apply";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "../src/sync/dao";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const DAO_CID = "QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SPRB = "0x55f4a38deb10823ebcd01433df4ed037733c2268";

const URI_FIELDS = ["membersURI", "proposalsURI", "activityLogURI", "governanceURI", "contractsURI", "bodiesURI", "statusURI"] as const;

async function request(path: string, init?: RequestInit, bindings: Env = env): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function getJson(path: string): Promise<{ response: Response; body: Record<string, unknown> }> {
	const response = await request(path);
	const text = await response.text();
	return { response, body: JSON.parse(text) as Record<string, unknown> };
}

/** The shared headers of every response. */
function expectSharedHeaders(response: Response) {
	expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
	expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
	expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
}

/** Loads the real history into `events`, the DAO's metadata into `metadata`, rebuilds, and sets the cursor. */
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
	await db.prepare("UPDATE sync_state SET cursor_block = ?, synced_at = ?").bind(LAST, SYNCED_AT).run();
}

beforeAll(seed);
afterEach(() => vi.restoreAllMocks());

describe("GET /v1/dao", () => {
	it("is the daoURI document with the DAO's name, description, homepage and absolute URIs", async () => {
		const { response, body } = await getJson("/v1/dao");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(body["@context"]).toBe(DAO_CONTEXT);
		expect(body["@context"]).toBe("http://www.daostar.org/schemas");
		expect(body.type).toBe("DAO");
		expect(body.name).toBe("SuperBenefit");
		expect(body.description).toBe("A purpose-aligned network");
		expect(body.homepage).toBe(env.SITE_URL);
		for (const field of URI_FIELDS) {
			expect(typeof body[field]).toBe("string");
			expect(String(body[field]).startsWith(env.PUBLIC_URL)).toBe(true);
		}
		expect(body.contractsURI).toBe(`${env.PUBLIC_URL}/v1/contracts`);
		expect(body.governanceURI).toBe(`${env.PUBLIC_URL}/v1/governance.md`);
		expect(body.asOf).toEqual({ block: LAST, time: SYNCED_AT });
		expect(daoDocument.safeParse(body).success).toBe(true);
		expect(emptyFields(body)).toEqual([]);
	});

	it("uses none of the names the DAOIPs reserve on the daoURI document", async () => {
		const { body } = await getJson("/v1/dao");
		for (const field of RESERVED_DAO_FIELDS) expect(body).not.toHaveProperty(field);
		// The only fields ending in URI are the five standard ones and our two extensions.
		expect(Object.keys(body).filter((key) => key.endsWith("URI")).sort()).toEqual([...URI_FIELDS].sort());
	});

	it("omits a null or empty name and description instead of emitting null or \"\"", async () => {
		const db = env.DB;
		const saved = await db.prepare("SELECT name, description FROM dao").first<{ name: string; description: string }>();
		await db.prepare("UPDATE dao SET name = NULL, description = ''").run();
		try {
			const { response, body } = await getJson("/v1/dao");
			expect(response.status).toBe(200);
			expect(body).not.toHaveProperty("name");
			expect(body).not.toHaveProperty("description");
			expect(emptyFields(body)).toEqual([]);
			expect(daoDocument.safeParse(body).success).toBe(true);
		} finally {
			await db.prepare("UPDATE dao SET name = ?, description = ?").bind(saved?.name ?? null, saved?.description ?? null).run();
		}
	});
});

describe("GET /v1/contracts", () => {
	it("lists checksummed CAIP-10 ids of the DAO, installed plugins, the token and condition 0x4256…337e, not the PluginSetupProcessor", async () => {
		const { response, body } = await getJson("/v1/contracts");
		expect(response.status).toBe(200);
		expect(body["@context"]).toBe(CONTEXT);
		expect(body["@context"]).toBe("https://www.daostar.org/schemas");
		expect(contractsDocument.safeParse(body).success).toBe(true);
		const contracts = body.contracts as { id: string; name?: string; description?: string }[];
		const ids = contracts.map((c) => c.id);
		for (const id of ids) {
			expect(id).toMatch(/^eip155:1:0x[0-9a-fA-F]{40}$/);
			expect(isChecksummedCaip10(id)).toBe(true);
		}
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids[0]).toBe(`eip155:1:${getAddress(DAO_ADDRESS)}`);
		expect(ids).toContain(`eip155:1:${getAddress(CONDITION)}`);
		expect(ids).toContain("eip155:1:0x42560Cc7427B3814B5E32B3172B3DB781fa8337e");
		expect(ids).toContain(`eip155:1:${getAddress(ADMIN)}`);
		expect(ids).toContain(`eip155:1:${getAddress(GCP)}`);
		expect(ids).toContain(`eip155:1:${getAddress(SPRB)}`);
		expect(ids.map((id) => id.toLowerCase())).not.toContain(`eip155:1:${PLUGIN_SETUP_PROCESSOR_ADDRESS}`);
		expect(contracts.find((c) => c.id.toLowerCase().endsWith(SPRB))?.name).toMatch(/token$/);
		expect(body.asOf).toEqual({ block: LAST, time: SYNCED_AT });
		expect(emptyFields(body)).toEqual([]);
	});

	it("lists exactly the installed plugins, their helpers and the current grants' conditions", async () => {
		const db = env.DB;
		const { results: plugins } = await db
			.prepare("SELECT address, helpers FROM plugins WHERE installed_block IS NOT NULL AND uninstalled_block IS NULL")
			.all<{ address: string; helpers: string }>();
		const { results: conditions } = await db
			.prepare("SELECT DISTINCT condition_addr AS address FROM permissions WHERE condition_addr IS NOT NULL")
			.all<{ address: string }>();
		const expected = new Set([DAO_ADDRESS, ...plugins.flatMap((p) => [p.address, ...(JSON.parse(p.helpers) as string[])]), ...conditions.map((c) => c.address)]);
		expected.delete(PLUGIN_SETUP_PROCESSOR_ADDRESS);
		const { body } = await getJson("/v1/contracts");
		const listed = (body.contracts as { id: string }[]).map((c) => c.id.slice("eip155:1:".length).toLowerCase());
		expect(new Set(listed)).toEqual(expected);
		expect(conditions.map((c) => c.address)).toContain(CONDITION);
	});

	it("leaves an uninstalled plugin and the PluginSetupProcessor out even when the tables name them", () => {
		const head = { dao_name: null, as_of_block: null, as_of_time: null };
		const plugin = { role: "plugin" as const, kind: "multisig", build: "1.3", slug: null, name: "", helpers: `["${PLUGIN_SETUP_PROCESSOR_ADDRESS}"]` };
		const doc = contractsOf(head, [
			{ ...plugin, address: GCP },
			{ role: "condition", address: PLUGIN_SETUP_PROCESSOR_ADDRESS, kind: null, build: null, slug: null, name: null, helpers: null },
		]);
		expect(doc.contracts.map((c) => c.id)).toEqual([`eip155:1:${getAddress(DAO_ADDRESS)}`, `eip155:1:${getAddress(GCP)}`]);
		// A null DAO name and a blank plugin name fall back to fixed labels; nothing is null or "".
		expect(doc.contracts.map((c) => c.name)).toEqual(["DAO", "Multisig plugin 0x05e7…6020"]);
		expect(doc.asOf).toEqual({});
		expect(emptyFields(JSON.parse(JSON.stringify(doc)))).toEqual([]);
	});
});

describe("shared rules", () => {
	it("sets Cache-Control and CORS on every response, errors included, and no credentials header", async () => {
		for (const path of ["/v1/dao", "/v1/contracts", "/v1/nothing-here", "/"]) {
			expectSharedHeaders(await request(path));
			expectSharedHeaders(await request(path, { method: "HEAD" }));
			expectSharedHeaders(await request(path, { method: "POST" }));
		}
		expectSharedHeaders(await request("/v1/dao", { headers: { Origin: "https://example.org" } }));
	});

	it("answers POST and other methods with the JSON error shape and 405", async () => {
		for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
			const response = await request("/v1/dao", { method });
			expect(response.status).toBe(405);
			expect(response.headers.get("Allow")).toBe("GET, HEAD");
			expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
			expect(await response.json()).toEqual({ error: { status: 405, code: "method_not_allowed", message: "Only GET and HEAD are allowed." } });
		}
	});

	it("answers HEAD like GET without a body", async () => {
		for (const path of ["/v1/dao", "/v1/contracts"]) {
			const response = await request(path, { method: "HEAD" });
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
			expect(await response.text()).toBe("");
		}
	});

	it("answers an unknown path with the JSON error shape and 404", async () => {
		const response = await request("/v1/nothing-here");
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: { status: 404, code: "not_found", message: "Not found." } });
	});

	it("answers a D1 failure with the JSON error shape, no details and no-store", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const broken = {
			...env,
			DB: {
				prepare() {
					throw new Error("D1_ERROR: secret upstream detail");
				},
			} as unknown as D1Database,
		};
		for (const path of ["/v1/dao", "/v1/contracts"]) {
			const response = await request(path, undefined, broken);
			expect(response.status).toBe(500);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
			const text = await response.text();
			expect(text).not.toContain("secret");
			expect(JSON.parse(text)).toEqual({ error: { status: 500, code: "internal", message: "The server could not read its data." } });
		}
		expect(error).toHaveBeenCalled();
	});

	it("still answers both routes with fetch mocked to throw, and never calls it", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			throw new Error("network is down");
		});
		for (const path of ["/v1/dao", "/v1/contracts"]) {
			const response = await request(path);
			expect(response.status).toBe(200);
			await response.text();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("gives asOf as an empty object, and no null or \"\", before the first sync", async () => {
		const doc = JSON.parse(JSON.stringify(daoDocumentOf(null, env))) as Record<string, unknown>;
		expect(doc.asOf).toEqual({});
		expect(emptyFields(doc)).toEqual([]);
		const db = env.DB;
		await db.prepare("UPDATE sync_state SET cursor_block = NULL, synced_at = NULL").run();
		try {
			for (const path of ["/v1/dao", "/v1/contracts"]) {
				const { body } = await getJson(path);
				expect(body.asOf).toEqual({});
				expect(emptyFields(body)).toEqual([]);
			}
		} finally {
			await db.prepare("UPDATE sync_state SET cursor_block = ?, synced_at = ?").bind(LAST, SYNCED_AT).run();
		}
	});
});
