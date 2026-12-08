// The members document (#17): GET /v1/members against the real history
// rebuilt into D1, plus a seeded ENS name and a seeded member of an
// uninstalled plugin.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAddress } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import { CONTEXT, emptyFields, isChecksummedCaip10, membersDocument } from "../src/api/daoip2";
import { CACHE_CONTROL } from "../src/api/http";
import { membersOf, membersResponse } from "../src/api/members";
import worker from "../src/index";
import { rebuild } from "../src/sync/apply";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const ENS_NAME = "superbenefit-member.eth";
const OLD_PLUGIN = "0x2222222222222222222222222222222222222222";
const OLD_MEMBER = "0x3333333333333333333333333333333333333333";

interface Membership {
	body: string;
	role: string;
	weight?: string;
	balance?: string;
	delegate?: string;
	evidence: { tx: string; logIndex: number };
}
interface Member {
	id: string;
	address: string;
	ensName?: string;
	memberships: Membership[];
}
interface MemberRow {
	plugin: string;
	address: string;
	role: string;
	weight: string | null;
	balance: string | null;
	delegate: string | null;
	since_tx: string;
	since_log_index: number;
}

let rows: MemberRow[] = [];
let tokenPlugins: Set<string>;
/** An address that is both a GCP signer and a token holder in the real history. */
let both: string;

async function request(path: string, init?: RequestInit, bindings: Env = env): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function getMembers(bindings: Env = env): Promise<{ response: Response; body: Record<string, unknown>; members: Member[] }> {
	const response = await request("/v1/members", undefined, bindings);
	const body = JSON.parse(await response.text()) as Record<string, unknown>;
	return { response, body, members: (body.members ?? []) as Member[] };
}

/** env with DB wrapped to count the statements prepared and the calls that run them. */
function counting(): { bindings: Env; prepared: string[]; runs: string[] } {
	const prepared: string[] = [];
	const runs: string[] = [];
	const db = env.DB;
	const DB = new Proxy(db, {
		get(target, key) {
			if (key === "prepare") {
				return (sql: string) => {
					prepared.push(sql);
					const statement = target.prepare(sql);
					return new Proxy(statement, {
						get(s, k) {
							const value = Reflect.get(s, k) as unknown;
							if (typeof value !== "function") return value;
							return (...args: unknown[]) => {
								if (k === "first" || k === "all" || k === "run" || k === "raw") runs.push(String(k));
								return (value as (...a: unknown[]) => unknown).apply(s, args);
							};
						},
					});
				};
			}
			if (key === "batch") {
				return (statements: D1PreparedStatement[]) => {
					runs.push("batch");
					return target.batch(statements);
				};
			}
			const value = Reflect.get(target, key) as unknown;
			return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		},
	});
	return { bindings: { ...env, DB }, prepared, runs };
}

beforeAll(async () => {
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
		db.prepare("DELETE FROM names"),
	]);
	await rebuild(db);
	rows = (await db.prepare("SELECT * FROM members ORDER BY plugin, address").all<MemberRow>()).results;
	const plugins = (await db.prepare("SELECT address, kind FROM plugins WHERE installed_block IS NOT NULL AND uninstalled_block IS NULL").all<{ address: string; kind: string }>()).results;
	tokenPlugins = new Set(plugins.filter((p) => p.kind === "tokenVoting").map((p) => p.address));
	const signers = new Set(rows.filter((r) => r.plugin === GCP && r.role === "signer").map((r) => r.address));
	const found = rows.find((r) => tokenPlugins.has(r.plugin) && r.role === "holder" && signers.has(r.address));
	if (found === undefined) throw new Error("the real history has no GCP signer who is also a token holder");
	both = found.address;
	await db.batch([
		db.prepare("UPDATE sync_state SET cursor_block = ?, synced_at = ?").bind(LAST, SYNCED_AT),
		db.prepare("INSERT INTO names (address, ens, resolved_at) VALUES (?, ?, ?)").bind(both, ENS_NAME, SYNCED_AT),
		db
			.prepare("INSERT INTO plugins (address, kind, build, slug, name, settings, metadata_cid, supported, installed_block, uninstalled_block, helpers) VALUES (?, 'multisig', '1.3', NULL, NULL, NULL, NULL, 1, 26400000, 26500000, '[]')")
			.bind(OLD_PLUGIN),
		db
			.prepare("INSERT INTO members (plugin, address, role, weight, balance, delegate, since_tx, since_log_index) VALUES (?, ?, 'signer', NULL, NULL, NULL, ?, 1)")
			.bind(OLD_PLUGIN, OLD_MEMBER, `0x${"cd".repeat(32)}`),
	]);
});

describe("GET /v1/members", () => {
	it("is a DAOIP-2 members document with the https context, type DAO and asOf", async () => {
		const { response, body } = await getMembers();
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(body["@context"]).toBe("https://www.daostar.org/schemas");
		expect(body["@context"]).toBe(CONTEXT);
		expect(body.type).toBe("DAO");
		expect(body.asOf).toEqual({ block: LAST, time: SYNCED_AT });
		expect(membersDocument.safeParse(body).success).toBe(true);
		expect(membersResponse.safeParse(body).success).toBe(true);
		expect(emptyFields(body)).toEqual([]);
	});

	it("lists each address once, in address order, with one membership per installed body", async () => {
		const { members } = await getMembers();
		const addresses = members.map((m) => m.address.toLowerCase());
		expect(new Set(addresses).size).toBe(addresses.length);
		expect(addresses).toEqual([...addresses].sort());
		const expected = new Set(rows.map((r) => r.address));
		expect(new Set(addresses)).toEqual(expected);
		const count = members.reduce((n, m) => n + m.memberships.length, 0);
		expect(count).toBe(rows.length);
	});

	it("gives a GCP signer who holds tokens one entry with two memberships", async () => {
		const { members } = await getMembers();
		const entries = members.filter((m) => m.address.toLowerCase() === both);
		expect(entries).toHaveLength(1);
		const [member] = entries;
		const bodies = member!.memberships.map((m) => m.body);
		expect(bodies).toContain(`eip155:1:${getAddress(GCP)}`);
		expect(member!.memberships.map((m) => m.role).sort()).toEqual(["holder", "signer"]);
		expect(member!.memberships).toHaveLength(rows.filter((r) => r.address === both).length);
		expect(member!.memberships.length).toBeGreaterThanOrEqual(2);
	});

	it("uses eip155:1:<checksummed address> as id and the same checksummed address as address", async () => {
		const { members } = await getMembers();
		expect(members.length).toBeGreaterThan(0);
		for (const member of members) {
			expect(isChecksummedCaip10(member.id)).toBe(true);
			expect(member.address).toBe(getAddress(member.address));
			expect(member.id).toBe(`eip155:1:${member.address}`);
			for (const membership of member.memberships) expect(isChecksummedCaip10(membership.body)).toBe(true);
		}
	});

	it("serves the stored ENS name and omits ensName for an address with none", async () => {
		const { members } = await getMembers();
		const named = members.find((m) => m.address.toLowerCase() === both)!;
		expect(named.ensName).toBe(ENS_NAME);
		const unnamed = members.filter((m) => m.address.toLowerCase() !== both);
		expect(unnamed.length).toBeGreaterThan(0);
		for (const member of unnamed) expect(member).not.toHaveProperty("ensName");
	});

	it("gives token memberships weight, balance and delegate, and signer memberships none of them", async () => {
		const { members } = await getMembers();
		const all = members.flatMap((m) => m.memberships.map((ms) => ({ member: m, ms })));
		const holders = all.filter(({ ms }) => ms.role === "holder");
		const signers = all.filter(({ ms }) => ms.role === "signer");
		expect(holders.length).toBeGreaterThan(0);
		expect(signers.length).toBeGreaterThan(0);
		for (const { ms } of holders) {
			expect(tokenPlugins.has(ms.body.slice("eip155:1:".length).toLowerCase())).toBe(true);
			expect(ms.weight).toMatch(/^\d+$/);
			expect(ms.balance).toMatch(/^\d+$/);
		}
		// The signer-holder has delegated, so its delegate is present.
		const both_ = holders.find(({ member }) => member.address.toLowerCase() === both)!;
		const row = rows.find((r) => r.address === both && tokenPlugins.has(r.plugin))!;
		expect(both_.ms).toEqual({
			body: `eip155:1:${getAddress(row.plugin)}`,
			role: "holder",
			weight: row.weight,
			balance: row.balance,
			delegate: getAddress(row.delegate!),
			evidence: { tx: row.since_tx, logIndex: row.since_log_index },
		});
		for (const { ms } of signers) {
			expect(ms).not.toHaveProperty("weight");
			expect(ms).not.toHaveProperty("balance");
			expect(ms).not.toHaveProperty("delegate");
			expect(Object.keys(ms).sort()).toEqual(["body", "evidence", "role"]);
		}
	});

	it("gives every membership the evidence of its seeded since_tx and since_log_index", async () => {
		const { members } = await getMembers();
		let checked = 0;
		for (const member of members) {
			for (const ms of member.memberships) {
				const row = rows.find((r) => r.address === member.address.toLowerCase() && getAddress(r.plugin) === ms.body.slice("eip155:1:".length));
				expect(row).toBeDefined();
				expect(ms.role).toBe(row!.role);
				expect(ms.evidence).toEqual({ tx: row!.since_tx, logIndex: row!.since_log_index });
				expect(ms.evidence.tx).toMatch(/^0x[0-9a-f]{64}$/);
				checked++;
			}
		}
		expect(checked).toBe(rows.length);
	});

	it("leaves out members of a plugin that is no longer installed", async () => {
		const { members } = await getMembers();
		expect(members.some((m) => m.address.toLowerCase() === OLD_MEMBER)).toBe(false);
		expect(members.some((m) => m.memberships.some((ms) => ms.body === `eip155:1:${getAddress(OLD_PLUGIN)}`))).toBe(false);
	});

	it("issues at most two D1 queries", async () => {
		const { bindings, prepared, runs } = counting();
		const { response, members } = await getMembers(bindings);
		expect(response.status).toBe(200);
		expect(members.length).toBeGreaterThan(0);
		expect(prepared.length).toBeGreaterThan(0);
		expect(prepared.length).toBeLessThanOrEqual(2);
		expect(runs).toEqual(["batch"]);
	});

	it("answers HEAD with no body", async () => {
		const head = await request("/v1/members", { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	});
});

describe("membersOf", () => {
	it("is an empty list with no name and an empty asOf before the first sync", () => {
		const doc = membersOf({ name: null, as_of_block: null, as_of_time: null }, []);
		expect(doc).toEqual({ "@context": CONTEXT, type: "DAO", members: [], asOf: {} });
		expect(JSON.parse(JSON.stringify(doc))).toEqual({ "@context": CONTEXT, type: "DAO", members: [], asOf: {} });
	});

	it("omits a holder's delegate when it never delegated and a blank ENS name", () => {
		const doc = membersOf({ name: "SuperBenefit", as_of_block: 1, as_of_time: 2 }, [
			{
				address: OLD_MEMBER,
				plugin: OLD_PLUGIN,
				role: "holder",
				weight: "0",
				balance: "5",
				delegate: null,
				since_tx: `0x${"ef".repeat(32)}`,
				since_log_index: 7,
				ens: "",
			},
		]);
		const json = JSON.parse(JSON.stringify(doc)) as { name: string; members: Member[] };
		expect(json.name).toBe("SuperBenefit");
		expect(json.members[0]).toEqual({
			id: `eip155:1:${getAddress(OLD_MEMBER)}`,
			address: getAddress(OLD_MEMBER),
			memberships: [{ body: `eip155:1:${getAddress(OLD_PLUGIN)}`, role: "holder", weight: "0", balance: "5", evidence: { tx: `0x${"ef".repeat(32)}`, logIndex: 7 } }],
		});
	});
});
