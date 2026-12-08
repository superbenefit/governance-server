// The bodies and status extension documents (#24): GET /v1/bodies and
// GET /v1/status against the real history rebuilt into D1, plus seeded rows
// for an unsupported plugin, an untyped proposal and an invalid declaration.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAddress } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ANY_ADDR_ID, bodiesOf, permissionName } from "../src/api/bodies";
import { CONTEXT, emptyFields, isChecksummedCaip10 } from "../src/api/daoip2";
import { CACHE_CONTROL } from "../src/api/http";
import { statusOf } from "../src/api/status";
import worker from "../src/index";
import { EXECUTE_PROPOSAL_PERMISSION_ID, loadInvalidTypes, loadUntyped, rebuild } from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const ANY_ADDR = "0xffffffffffffffffffffffffffffffffffffffff";
const UNSUPPORTED = "0x1111111111111111111111111111111111111111";
const UNTYPED_CID = "QmTestUntypedProposalMetadata0000000000000000";

type Json = Record<string, unknown>;
interface Permission {
	permission?: string;
	permissionId: string;
	where: string;
	who: string;
	condition?: { id: string; state?: { selectors: { where: string; selector: string; function?: string }[]; nativeTransfers: string[] } };
	evidence: { tx: string; logIndex: number };
}
interface Body {
	id: string;
	name: string;
	kind: string;
	supported: boolean;
	settings?: Json;
	helpers: string[];
	permissions: Permission[];
}

async function request(path: string, init?: RequestInit, bindings: Env = env): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function getJson(path: string, bindings: Env = env): Promise<{ response: Response; body: Json }> {
	const response = await request(path, undefined, bindings);
	return { response, body: JSON.parse(await response.text()) as Json };
}

async function bodies(): Promise<Body[]> {
	return (await getJson("/v1/bodies")).body.bodies as Body[];
}

async function status(): Promise<Json> {
	return (await getJson("/v1/status")).body.status as Json;
}

/** Loads the real history, rebuilds, sets the cursor, then seeds an unsupported plugin and an untyped proposal. */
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
	]);
	await rebuild(db);
	await db.batch([
		db.prepare("UPDATE sync_state SET cursor_block = ?, synced_at = ?, last_error = NULL").bind(LAST, SYNCED_AT),
		db
			.prepare("INSERT INTO plugins (address, kind, build, slug, name, settings, metadata_cid, supported, installed_block, uninstalled_block, helpers) VALUES (?, 'unknown', NULL, NULL, NULL, NULL, NULL, 0, 26600000, NULL, '[]')")
			.bind(UNSUPPORTED),
		db
			.prepare("INSERT INTO proposals (plugin, proposal_id, slug, proposal_type, created_tx, metadata_cid) VALUES (?, '99', 'GCP-99', NULL, ?, ?)")
			.bind(GCP, `0x${"ab".repeat(32)}`, UNTYPED_CID),
		db
			.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)")
			.bind(UNTYPED_CID, JSON.stringify({ title: "Untyped", description: "<p>Proposal type: treasury/bogus</p>" }), SYNCED_AT),
	]);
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

describe("daoURI extensions", () => {
	it("bodiesURI returns an object with key bodies and statusURI one with key status", async () => {
		const { body: dao } = await getJson("/v1/dao");
		for (const [field, key] of [
			["bodiesURI", "bodies"],
			["statusURI", "status"],
		] as const) {
			const uri = new URL(String(dao[field]));
			expect(`${uri.origin}`).toBe(new URL(env.PUBLIC_URL).origin);
			const { response, body } = await getJson(uri.pathname);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
			expect(body).toHaveProperty(key);
			expect(body["@context"]).toBe(CONTEXT);
		}
	});

	it("carries asOf and the shared Cache-Control on both routes, and nothing null or empty", async () => {
		for (const path of ["/v1/bodies", "/v1/status"]) {
			const { response, body } = await getJson(path);
			expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(body.asOf).toEqual({ block: LAST, time: SYNCED_AT });
			expect(emptyFields(body)).toEqual([]);
			const head = await request(path, { method: "HEAD" });
			expect(head.status).toBe(200);
			expect(head.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
			expect(await head.text()).toBe("");
		}
	});

	it("issues at most two D1 queries per request", async () => {
		for (const path of ["/v1/bodies", "/v1/status"]) {
			const { bindings, prepared } = counting();
			const { response } = await getJson(path, bindings);
			expect(response.status).toBe(200);
			expect(prepared.length).toBeGreaterThan(0);
			expect(prepared.length).toBeLessThanOrEqual(2);
		}
	});

	it("answers a D1 failure with the shared 500 and no-store, and never makes an outbound request", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			throw new Error("network is down");
		});
		const broken = {
			...env,
			DB: {
				prepare() {
					throw new Error("D1_ERROR: secret upstream detail");
				},
			} as unknown as D1Database,
		};
		for (const path of ["/v1/bodies", "/v1/status"]) {
			const response = await request(path, undefined, broken);
			expect(response.status).toBe(500);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(await response.text()).not.toContain("secret");
			expect((await request(path)).status).toBe(200);
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("GET /v1/bodies", () => {
	it("lists each installed plugin with its id, settings and permissions", async () => {
		const list = await bodies();
		const { results } = await env.DB.prepare("SELECT address FROM plugins WHERE installed_block IS NOT NULL AND uninstalled_block IS NULL ORDER BY rowid").all<{
			address: string;
		}>();
		expect(list.map((b) => b.id)).toEqual(results.map((r) => `eip155:1:${getAddress(r.address)}`));
		for (const body of list) expect(isChecksummedCaip10(body.id)).toBe(true);
		const gcp = list.find((b) => b.id === `eip155:1:${getAddress(GCP)}`);
		expect(gcp?.kind).toBe("multisig");
		expect(gcp?.supported).toBe(true);
		expect(gcp?.settings).toMatchObject({ onlyListed: true, minApprovals: "3" });
		const sbp = list.find((b) => b.id === `eip155:1:${getAddress(SBP)}`);
		expect(sbp?.helpers).toContain(`eip155:1:${getAddress("0x55f4a38deb10823ebcd01433df4ed037733c2268")}`);
		expect(list.find((b) => b.id === `eip155:1:${getAddress(UNSUPPORTED)}`)).toMatchObject({ kind: "unknown", supported: false, permissions: [] });
	});

	it("gives every permission the evidence of the grant in force", async () => {
		const { results } = await env.DB.prepare("SELECT * FROM permissions").all<{
			where_addr: string;
			who_addr: string;
			permission_id: string;
			granted_tx: string;
			granted_log_index: number;
		}>();
		const party = (a: string) => (a === ANY_ADDR ? ANY_ADDR_ID : `eip155:1:${getAddress(a)}`);
		const byKey = new Map(results.map((r) => [`${party(r.where_addr)} ${party(r.who_addr)} ${r.permission_id}`, r]));
		let served = 0;
		for (const body of await bodies()) {
			for (const p of body.permissions) {
				served++;
				const row = byKey.get(`${p.where} ${p.who} ${p.permissionId}`);
				expect(row, `${p.where} ${p.who} ${p.permissionId}`).toBeDefined();
				expect(p.evidence).toEqual({ tx: row?.granted_tx, logIndex: row?.granted_log_index });
				expect(p.evidence.tx).toMatch(/^0x[0-9a-f]{64}$/);
				expect(permissionName(p.permissionId)).toBe(p.permission);
			}
		}
		expect(served).toBeGreaterThan(0);
		// Every permission id in the real history has a name.
		for (const row of results) expect(permissionName(row.permission_id)).toBeDefined();
		// The SBP's conditional EXECUTE on the DAO: tx 0x4702…, log 537.
		const sbp = (await bodies()).find((b) => b.id === `eip155:1:${getAddress(SBP)}`);
		const execute = sbp?.permissions.find((p) => p.permission === "EXECUTE_PERMISSION");
		expect(execute?.evidence).toEqual({ tx: "0x47025948f24cc8e701129862fcbdda334afe1e4a584cc3b33b86c29bca3e7db7", logIndex: 537 });
		expect(execute?.where).toBe(`eip155:1:${getAddress(DAO_ADDRESS)}`);
	});

	it("writes ANY_ADDR grants as ANY_ADDR and lists condition 0x4256…337e's setMetadata", async () => {
		const list = await bodies();
		const gcp = list.find((b) => b.id === `eip155:1:${getAddress(GCP)}`);
		const anyone = gcp?.permissions.filter((p) => p.who === ANY_ADDR_ID) ?? [];
		expect(anyone.map((p) => p.permission).sort()).toEqual(["CREATE_PROPOSAL_PERMISSION", "EXECUTE_PROPOSAL_PERMISSION"]);
		expect(anyone.find((p) => p.permissionId === EXECUTE_PROPOSAL_PERMISSION_ID)?.condition).toBeUndefined();
		// A plugin's own helper condition: listed, its untracked state omitted.
		expect(anyone.find((p) => p.permission === "CREATE_PROPOSAL_PERMISSION")?.condition).toEqual({
			id: `eip155:1:${getAddress("0xa4d6877759daee284ef541a04cedb915e027ff6d")}`,
		});

		const sbp = list.find((b) => b.id === `eip155:1:${getAddress(SBP)}`);
		const guarded = sbp?.permissions.find((p) => p.condition?.id === `eip155:1:${getAddress(CONDITION)}`);
		expect(guarded?.permission).toBe("EXECUTE_PERMISSION");
		expect(guarded?.condition?.state).toEqual({
			selectors: [{ where: `eip155:1:${getAddress(DAO_ADDRESS)}`, selector: "0xee57e36f", function: "setMetadata" }],
			nativeTransfers: [],
		});

		const admin = list.find((b) => b.id === `eip155:1:${getAddress(ADMIN)}`);
		expect(admin?.permissions.filter((p) => p.permission === "EXECUTE_PROPOSAL_PERMISSION").length).toBe(2);
	});

	it("is an empty list with an empty asOf before the first sync", () => {
		const doc = bodiesOf([{ as_of_block: null, as_of_time: null, address: null, kind: null, build: null, slug: null, name: null, settings: null, supported: null, installed_block: null, helpers: null }], []);
		expect(doc).toEqual({ "@context": CONTEXT, bodies: [], asOf: {} });
	});
});

describe("GET /v1/status", () => {
	it("reports the cursor and sync time, and omits last_error when it is null", async () => {
		const s = await status();
		expect(s.cursor_block).toBe(LAST);
		expect(s.synced_at).toBe(SYNCED_AT);
		expect(s).not.toHaveProperty("last_error");
		await env.DB.prepare("UPDATE sync_state SET last_error = ?").bind("logs: every provider failed").run();
		try {
			expect((await status()).last_error).toBe("logs: every provider failed");
			await env.DB.prepare("UPDATE sync_state SET last_error = ''").run();
			expect(await status()).not.toHaveProperty("last_error");
		} finally {
			await env.DB.prepare("UPDATE sync_state SET last_error = NULL").run();
		}
	});

	it("lists the seeded unsupported plugin, the untyped proposal and its invalid declaration", async () => {
		const s = await status();
		expect(s.unsupported_plugins).toEqual([
			{ id: `eip155:1:${getAddress(UNSUPPORTED)}`, name: "Unknown plugin 0x1111…1111", kind: "unknown", installed: true },
		]);
		const id = `eip155:1:${getAddress(GCP)}?proposalId=99`;
		expect(s.untyped_proposals).toEqual([{ slug: "GCP-99", id }]);
		expect(s.invalid_type_declarations).toEqual([{ slug: "GCP-99", id, value: "treasury/bogus" }]);
		// The same lists the loaders read back.
		expect(await loadUntyped(env.DB)).toEqual(["GCP-99"]);
		expect((await loadInvalidTypes(env.DB)).map((d) => d.value)).toEqual(["treasury/bogus"]);
	});

	it("reports the registration as pointing here only when dao_uri is PUBLIC_URL + /v1/dao", async () => {
		const expected = `${env.PUBLIC_URL}/v1/dao`;
		const cases: [string | null, boolean][] = [
			[expected, true],
			[null, false],
			["", false],
			["https://example.org/v1/dao", false],
			[`${expected}/`, false],
		];
		try {
			for (const [value, here] of cases) {
				await env.DB.prepare("UPDATE dao SET dao_uri = ?").bind(value).run();
				const { body } = await getJson("/v1/status");
				const registration = (body.status as Json).registration as Json;
				expect(registration.points_here, String(value)).toBe(here);
				expect(registration.expected).toBe(expected);
				if (value) expect(registration.dao_uri).toBe(value);
				else expect(registration).not.toHaveProperty("dao_uri");
				expect(emptyFields(body)).toEqual([]);
			}
		} finally {
			await env.DB.prepare("UPDATE dao SET dao_uri = NULL").run();
		}
	});

	it("tolerates a trailing slash on PUBLIC_URL and omits everything before the first sync", () => {
		const doc = statusOf(null, [], { PUBLIC_URL: `${env.PUBLIC_URL}/` });
		expect(doc.status.registration).toEqual({ expected: `${env.PUBLIC_URL}/v1/dao`, points_here: false });
		const json = JSON.parse(JSON.stringify(doc)) as Json;
		expect(json.asOf).toEqual({});
		expect(json.status).toEqual({
			unsupported_plugins: [],
			untyped_proposals: [],
			invalid_type_declarations: [],
			registration: { expected: `${env.PUBLIC_URL}/v1/dao`, points_here: false },
		});
	});
});
