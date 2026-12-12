// The proposals document, the proposal detail and the activity log (#18):
// GET /api/v1/proposals, GET /api/v1/proposals/{slug} and GET /api/v1/activity against the
// real history and real IPFS metadata rebuilt into D1, plus a stored read on
// GCP-1 and one seeded proposal with no type, metadata or activity.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAddress } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import { activityLogResponse } from "../src/api/activity";
import { CONTEXT, activityLogDocument, emptyFields, isChecksummedCaip10, proposalsDocument } from "../src/api/daoip2";
import { CACHE_CONTROL, ERROR_CACHE_CONTROL } from "../src/api/http";
import { SLUG_PATTERN, actionOf, proposalDetailResponse, proposalsResponse } from "../src/api/proposals";
import worker from "../src/index";
import { rebuild } from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { decodeBlock, supportedCid } from "../src/sync/ipfs";
import { aragonAppUrl, deriveActivities } from "../src/sync/proposals";
import history from "./fixtures/aragon/history.json";
import ipfs from "./fixtures/ipfs/blocks.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
type Json = Record<string, unknown>;
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";
const GCP_1_CID = "QmfT22eQJHTukxjrsK4cKmwhXiMsy1ijXKcbG1oLBpd8g3";
const GCP_1_TALLY = { approvals: "2", minApprovals: "3" };
const SEEDED_TX = `0x${"ab".repeat(32)}`;

interface Call {
	type: string;
	operation: string;
	from: string;
	to: string;
	value: string;
	data: string;
}
interface LogRef {
	tx: string;
	logIndex?: number;
}
interface Proposal extends Json {
	type: string;
	id: string;
	slug: string;
	name?: string;
	contentURI?: string;
	status?: string;
	calls: Call[];
	body: string;
	evidence: { created: LogRef; executed?: LogRef };
	links: { aragon: string };
}
interface Activity {
	id: string;
	type: string;
	proposal: { type: string; id: string; slug: string };
	member: { id: string };
	kind: string;
	option?: string;
	weight?: string;
	current?: boolean;
	block: number;
	time: number;
	tx: string;
	logIndex: number;
}
interface ProposalDbRow {
	plugin: string;
	proposal_id: string;
	slug: string;
	status: string | null;
	proposal_type: string | null;
	metadata_cid: string | null;
	proposer: string | null;
	created_tx: string;
	created_log_index: number | null;
	executed_tx: string | null;
	actions: string | null;
}
interface ActivityDbRow {
	kind: string;
	plugin: string;
	proposal_id: string;
	member: string | null;
	block: number;
	tx: string;
	log_index: number;
}
interface EventDbRow {
	block: number;
	log_index: number;
	tx: string;
	address: string;
	name: string;
	args: string;
}

let proposals: ProposalDbRow[] = [];
let activities: ActivityDbRow[] = [];
let events: EventDbRow[] = [];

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

/** Every proposal in /api/v1/proposals, on-chain and legacy. */
async function listAll(): Promise<Proposal[]> {
	return (await getJson("/api/v1/proposals")).body.proposals as Proposal[];
}

/** The on-chain proposals of /api/v1/proposals (the legacy Snapshot ones are tested in test/legacy.test.ts). */
async function list(): Promise<Proposal[]> {
	return (await listAll()).filter((p) => p.source === "aragon");
}

/** The on-chain activities of /api/v1/activity. */
function onChain(items: Activity[]): Activity[] {
	return items.filter((a) => a.id.startsWith("eip155:"));
}

/** env with DB wrapped to record the statements prepared and the batches run. */
function counting(): { bindings: Env; prepared: string[]; batches: number[] } {
	const prepared: string[] = [];
	const batches: number[] = [];
	const db = env.DB;
	const DB = new Proxy(db, {
		get(target, key) {
			if (key === "prepare") {
				return (sql: string) => {
					prepared.push(sql);
					return target.prepare(sql);
				};
			}
			if (key === "batch") {
				return (statements: D1PreparedStatement[]) => {
					batches.push(statements.length);
					return target.batch(statements);
				};
			}
			const value = Reflect.get(target, key) as unknown;
			return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		},
	});
	return { bindings: { ...env, DB }, prepared, batches };
}

/** The real metadata files from the IPFS fixture, plus GCP's plugin metadata (not in the fixture), as in proposals.test.ts. */
function fixtureMetadata(): [string, string][] {
	const out: [string, string][] = [];
	for (const [cid, block] of Object.entries(ipfs.blocks as Record<string, string>)) {
		const content = decodeBlock(supportedCid(cid)!, Uint8Array.from(atob(block), (c) => c.charCodeAt(0)));
		if (content.status !== "file") throw new Error(`fixture block ${cid} is not a file`);
		out.push([cid, new TextDecoder().decode(content.bytes)]);
	}
	out.push([GCP_CID, JSON.stringify({ name: "General Circle", description: "", processKey: "GCP", links: [] })]);
	return out;
}

beforeAll(async () => {
	const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 0 });
	const decoded = decodeTimed((history.logs as RawLog[]).map(timed));
	const db = env.DB;
	await db.batch([
		db.prepare("DELETE FROM events"),
		...decoded.map((e) =>
			db
				.prepare("INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(e.block, e.time, e.log_index, e.tx, e.address, e.name, e.args, e.topics, e.data),
		),
		db.prepare("DELETE FROM metadata"),
		db.prepare("DELETE FROM proposals"),
		db.prepare("DELETE FROM activities"),
		...fixtureMetadata().map(([cid, json]) => db.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, json, SYNCED_AT)),
	]);
	const { proposals: open } = await rebuild(db);
	// Every rebuilt proposal archived as the archive step writes it: the Admin
	// ones EXECUTED with their execution, GCP-1 EXPIRED with its final tally,
	// and the activities of each.
	const archivedActivities = deriveActivities(decoded, open);
	const executedTx = (p: { plugin: string; proposal_id: string }) =>
		archivedActivities.find((a) => a.kind === "executed" && a.plugin === p.plugin && a.proposal_id === p.proposal_id)?.tx ?? null;
	await db.batch([
		db.prepare("UPDATE sync_state SET cursor_block = ?, last_run_at = ?").bind(LAST, SYNCED_AT),
		...open.map((p) =>
			p.slug === "GCP-1"
				? db.prepare("UPDATE proposals SET status = 'EXPIRED', tally = ? WHERE slug = 'GCP-1'").bind(JSON.stringify(GCP_1_TALLY))
				: db.prepare("UPDATE proposals SET status = 'EXECUTED', executed_tx = ? WHERE slug = ?").bind(executedTx(p), p.slug),
		),
		...archivedActivities.map((a) =>
			db
				.prepare("INSERT INTO activities (kind, plugin, proposal_id, member, option, weight, current, block, time, tx, log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(a.kind, a.plugin, a.proposal_id, a.member, a.option, a.weight, a.current, a.block, a.time, a.tx, a.log_index),
		),
		// An open proposal with no type, no metadata, no actions and no activity.
		db
			.prepare("INSERT INTO proposals (plugin, proposal_id, slug, status, proposal_type, created_tx) VALUES (?, '9', 'SBP-9', 'OPEN', NULL, ?)")
			.bind(SBP, SEEDED_TX),
	]);
	proposals = (await db.prepare("SELECT * FROM proposals ORDER BY rowid").all<ProposalDbRow>()).results;
	activities = (await db.prepare("SELECT * FROM activities ORDER BY block, log_index").all<ActivityDbRow>()).results;
	events = (await db.prepare("SELECT block, log_index, tx, address, name, args FROM events ORDER BY block, log_index").all<EventDbRow>()).results;
});

describe("GET /api/v1/proposals", () => {
	it("is a DAOIP-2 proposals document with the https context, no asOf and no empty fields", async () => {
		const { response, body } = await getJson("/api/v1/proposals");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(body["@context"]).toBe(CONTEXT);
		expect(body.type).toBe("DAO");
		expect(body).not.toHaveProperty("asOf");
		expect(proposalsDocument.safeParse(body).success).toBe(true);
		expect(proposalsResponse.safeParse(body).success).toBe(true);
		expect(emptyFields(body)).toEqual([]);
	});

	it("lists every proposal once, in creation order, with the legacy ones after them", async () => {
		const all = await listAll();
		const items = await list();
		expect(all.slice(0, items.length)).toEqual(items);
		expect(all.slice(items.length).every((p) => p.source === "snapshot")).toBe(true);
		expect(items.map((p) => p.slug)).toEqual(["ADMIN-1", "ADMIN-2", "ADMIN-3", "GCP-1", "ADMIN-4", "SBP-9"]);
		expect(items.map((p) => p.slug)).toEqual(proposals.map((p) => p.slug));
		for (const item of items) expect(item.type).toBe("proposal");
	});

	it("ids an Aragon proposal as eip155:1:<plugin address>?proposalId=<decimal id>", async () => {
		const items = await list();
		for (const item of items) {
			const row = proposals.find((p) => p.slug === item.slug)!;
			expect(item.id).toBe(`eip155:1:${getAddress(row.plugin)}?proposalId=${BigInt(row.proposal_id).toString()}`);
			expect(item.id).toMatch(/^eip155:1:0x[0-9a-fA-F]{40}\?proposalId=(0|[1-9][0-9]*)$/);
			expect(isChecksummedCaip10(item.id.split("?")[0]!)).toBe(true);
			expect(item.body).toBe(`eip155:1:${getAddress(row.plugin)}`);
		}
		// GCP-1's on-chain id is a large uint256, served in full.
		expect(items.find((p) => p.slug === "GCP-1")!.id).toMatch(new RegExp(`^eip155:1:${getAddress(GCP)}\\?proposalId=18005928798377252356\\d+$`));
	});

	it("gives calls as CallDataEVM from the DAO with the raw ProposalCreated calldata", async () => {
		const items = await list();
		const created = events.filter((e) => e.name === "ProposalCreated");
		let checked = 0;
		for (const item of items) {
			const row = proposals.find((p) => p.slug === item.slug)!;
			const event = created.find((e) => e.tx === row.created_tx && e.address === row.plugin);
			const raw = event === undefined ? [] : ((JSON.parse(event.args) as { actions: { to: string; value: string; data: string }[] }).actions ?? []);
			expect(item.calls).toEqual(
				raw.map((a) => ({ type: "CallDataEVM", operation: "call", from: getAddress(DAO_ADDRESS), to: getAddress(a.to), value: a.value, data: a.data })),
			);
			for (const call of item.calls) {
				expect(Object.keys(call)).toEqual(["type", "operation", "from", "to", "value", "data"]);
				expect(call.from).toMatch(/^0x[0-9a-fA-F]{40}$/);
				expect(call.to).toMatch(/^0x[0-9a-fA-F]{40}$/);
				expect(call.value).toMatch(/^\d+$/);
				expect(call.data).toMatch(/^0x([0-9a-f]{2})*$/);
			}
			checked += item.calls.length;
		}
		expect(checked).toBeGreaterThan(0);
		expect(items.find((p) => p.slug === "SBP-9")!.calls).toEqual([]);
	});

	it("gives contentURI as ipfs://<metadata CID> and status verbatim", async () => {
		const items = await list();
		for (const item of items) {
			const row = proposals.find((p) => p.slug === item.slug)!;
			if (row.metadata_cid === null) expect(item).not.toHaveProperty("contentURI");
			else expect(item.contentURI).toBe(`ipfs://${row.metadata_cid}`);
			if (row.status === null) expect(item).not.toHaveProperty("status");
			else expect(item.status).toBe(row.status);
		}
		const gcp1 = items.find((p) => p.slug === "GCP-1")!;
		expect(gcp1.contentURI).toBe(`ipfs://${GCP_1_CID}`);
		expect(gcp1.status).toBe("EXPIRED");
		expect(gcp1.tally).toEqual(GCP_1_TALLY);
		expect(gcp1.name).toBe("Switch rather's GC signer addresses");
		expect(gcp1.summary).toBe("Swap signer.agoraea.eth for rathermercurial.eth");
		expect(items.find((p) => p.slug === "ADMIN-1")!.status).toBe("EXECUTED");
		const open = items.find((p) => p.slug === "SBP-9")!;
		expect(open.status).toBe("OPEN");
		expect(open).not.toHaveProperty("tally");
	});

	it("gives the proposer as a checksummed address", async () => {
		const items = await list();
		for (const item of items) {
			const row = proposals.find((p) => p.slug === item.slug)!;
			if (row.proposer === null) expect(item).not.toHaveProperty("proposer");
			else expect(item.proposer).toBe(getAddress(row.proposer));
		}
		expect(items.find((p) => p.slug === "GCP-1")!.proposer).toBe(getAddress("0x042711077275b356e979f0a39f3be2c3adc2a0f7"));
		expect(items.find((p) => p.slug === "SBP-9")).not.toHaveProperty("proposer");
	});

	it('spells the type "proposal-type" and omits it when there is none', async () => {
		const items = await list();
		const gcp1 = items.find((p) => p.slug === "GCP-1")!;
		expect(gcp1["proposal-type"]).toBe("metagov/small-change");
		expect(gcp1.proposalTypeSource).toBe("derived");
		for (const item of items) {
			expect(item).not.toHaveProperty("proposalType");
			expect(item).not.toHaveProperty("proposal_type");
		}
		const untyped = items.find((p) => p.slug === "SBP-9")!;
		expect(untyped).not.toHaveProperty("proposal-type");
		expect(untyped).not.toHaveProperty("proposalTypeSource");
		expect(untyped).not.toHaveProperty("name");
		expect(untyped).not.toHaveProperty("contentURI");
	});

	it("has no description key on any list item", async () => {
		const items = await list();
		expect(items.length).toBeGreaterThan(0);
		for (const item of items) {
			expect(Object.keys(item)).not.toContain("description");
			expect(Object.keys(item)).not.toContain("actions");
			expect(Object.keys(item)).not.toContain("activities");
		}
	});

	it("links the Aragon app and gives creation and execution evidence", async () => {
		const items = await list();
		for (const item of items) {
			const row = proposals.find((p) => p.slug === item.slug)!;
			expect(item.links).toEqual({ aragon: aragonAppUrl(item.slug) });
			expect(item.source).toBe("aragon");
			const own = (a: ActivityDbRow) => a.plugin === row.plugin && a.proposal_id === row.proposal_id;
			const created = activities.find((a) => own(a) && a.kind === "created");
			expect(item.evidence.created).toEqual(row.created_log_index === null ? { tx: row.created_tx } : { tx: row.created_tx, logIndex: row.created_log_index });
			if (created !== undefined) expect(row.created_log_index).toBe(created.log_index);
			if (row.executed_tx === null) {
				expect(item.evidence).not.toHaveProperty("executed");
			} else {
				const executed = activities.find((a) => own(a) && a.kind === "executed")!;
				expect(item.evidence.executed).toEqual({ tx: row.executed_tx, logIndex: executed.log_index });
			}
		}
		expect(items.find((p) => p.slug === "GCP-1")!.links.aragon).toBe("https://app.aragon.org/dao/ethereum-mainnet/sb.dao.eth/proposals/GCP-1");
		// ADMIN-1 executed in its creation transaction: both logs are real ones from the history.
		const admin1 = items.find((p) => p.slug === "ADMIN-1")!;
		expect(admin1.evidence.executed!.tx).toBe(admin1.evidence.created.tx);
		for (const ref of [admin1.evidence.created, admin1.evidence.executed!]) {
			const log = events.find((e) => e.tx === ref.tx && e.log_index === ref.logIndex)!;
			expect(log.name).toMatch(/^Proposal(Created|Executed)$/);
		}
		expect(items.find((p) => p.slug === "SBP-9")!.evidence).toEqual({ created: { tx: SEEDED_TX } });
	});

	it("reads D1 with two statements in one batch", async () => {
		const { bindings, prepared, batches } = counting();
		expect((await request("/api/v1/proposals", undefined, bindings)).status).toBe(200);
		expect(prepared).toHaveLength(2);
		expect(batches).toEqual([2]);
	});
});

describe("GET /api/v1/proposals/{slug}", () => {
	it("returns GCP-1 with its description, decoded actions and activities", async () => {
		const { response, body } = await getJson("/api/v1/proposals/GCP-1");
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(proposalDetailResponse.safeParse(body).success).toBe(true);
		expect(body["@context"]).toBe(CONTEXT);
		expect(body).not.toHaveProperty("asOf");
		const [item] = (await list()).filter((p) => p.slug === "GCP-1");
		expect(body).toMatchObject(item!);
		expect(body.description).toBe(
			"<p>Proposal to remove rathermercurial's secondary signer (signer.agoraea.eth) from the General Circle multisig, to be replaced with their primary signer (rathermercurial.eth)</p>",
		);
		const actions = body.actions as { to: string; value: string; data: string; contract?: string; function?: string; args?: Json }[];
		expect(actions.length).toBe(item!.calls.length);
		expect(actions.map((a) => a.function).sort()).toEqual(["addAddresses", "removeAddresses"]);
		actions.forEach((action, i) => {
			expect(action.contract).toBe("multisig");
			expect(action.args).toHaveProperty("_members");
			expect([action.to, action.value, action.data]).toEqual([item!.calls[i]!.to, item!.calls[i]!.value, item!.calls[i]!.data]);
		});
		const mine = body.activities as Activity[];
		expect(mine.map((a) => [a.kind, a.member.id, a.current])).toEqual([
			["created", `eip155:1:${getAddress("0x042711077275b356e979f0a39f3be2c3adc2a0f7")}`, undefined],
			["approval", `eip155:1:${getAddress("0x042711077275b356e979f0a39f3be2c3adc2a0f7")}`, true],
			["approval", `eip155:1:${getAddress("0x6c7c3806b3cae601b1d99c017e4592753ba8d41e")}`, true],
		]);
		for (const activity of mine) expect(activity.proposal).toEqual({ type: "proposal", id: item!.id, slug: "GCP-1" });
	});

	it("returns an Admin proposal, which has no description, with its executed activity", async () => {
		const { response, body } = await getJson("/api/v1/proposals/ADMIN-1");
		expect(response.status).toBe(200);
		expect(body).not.toHaveProperty("description");
		expect(body.status).toBe("EXECUTED");
		expect((body.activities as Activity[]).map((a) => a.kind)).toEqual(["created", "executed"]);
	});

	it("returns an open proposal without tally or activities", async () => {
		const { response, body } = await getJson("/api/v1/proposals/SBP-9");
		expect(response.status).toBe(200);
		expect(proposalDetailResponse.safeParse(body).success).toBe(true);
		expect(body.status).toBe("OPEN");
		expect(body).not.toHaveProperty("tally");
		expect(body).not.toHaveProperty("activities");
		expect(body).not.toHaveProperty("executable");
	});

	it("answers HEAD without a body", async () => {
		const response = await request("/api/v1/proposals/GCP-1", { method: "HEAD" });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
	});

	it.each(["GCP_1", "GCP-01", "GCP-0", "GCP-", "-1", "GCP-1-2", "GCP 1", "GCP-1%3B%20DROP%20TABLE%20proposals", "%2E%2E", "01-L", "L-1-L", `${"A".repeat(65)}-1`, "GCP-1x"])(
		"rejects the malformed slug %s with the JSON 404 before any D1 query",
		async (slug) => {
			const { bindings, prepared, batches } = counting();
			const response = await request(`/api/v1/proposals/${slug}`, undefined, bindings);
			expect(response.status).toBe(404);
			expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
			expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
			expect(await response.json()).toEqual({ error: { status: 404, code: "not_found", message: "Not found." } });
			expect(prepared).toEqual([]);
			expect(batches).toEqual([]);
		},
	);

	it.each(["GCP-999", "17-L", "NOPE-1"])("returns the JSON 404 for the unknown valid slug %s", async (slug) => {
		const { bindings, prepared, batches } = counting();
		const response = await request(`/api/v1/proposals/${slug}`, undefined, bindings);
		expect(response.status).toBe(404);
		expect(response.headers.get("Cache-Control")).not.toBe(ERROR_CACHE_CONTROL);
		expect(await response.json()).toEqual({ error: { status: 404, code: "not_found", message: "Not found." } });
		expect(prepared).toHaveLength(2);
		expect(batches).toEqual([2]);
	});

	it("admits on-chain, pending-metadata and legacy slugs in its pattern", () => {
		for (const slug of ["GCP-1", "ADMIN-4", "SBP-12", "CELL-3", `${GCP}-1`, "1-L", "16-L"]) expect(SLUG_PATTERN.test(slug)).toBe(true);
		for (const slug of ["GCP-01", "0-L", "gcp_1", "GCP-1/", "../x", ""]) expect(SLUG_PATTERN.test(slug)).toBe(false);
	});

	it("serves a raw action without contract, function or args", () => {
		const raw = { to: "0x1111111111111111111111111111111111111111", value: "5", data: "0xdeadbeef", contract: null, function: null, args: null };
		const action = actionOf(raw);
		expect(action).toEqual({ to: getAddress(raw.to), value: "5", data: "0xdeadbeef" });
		expect(JSON.parse(JSON.stringify(action))).toEqual({ to: getAddress(raw.to), value: "5", data: "0xdeadbeef" });
	});
});

describe("GET /api/v1/activity", () => {
	it("is a DAOIP-2 activity log with the https context, no asOf and no empty fields", async () => {
		const { response, body } = await getJson("/api/v1/activity");
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(body["@context"]).toBe(CONTEXT);
		expect(body.type).toBe("DAO");
		expect(body).not.toHaveProperty("asOf");
		expect(activityLogDocument.safeParse(body).success).toBe(true);
		expect(activityLogResponse.safeParse(body).success).toBe(true);
		expect(emptyFields(body)).toEqual([]);
	});

	it("lists every activity in block and log order, id eip155:1:<tx hash>:<log index>", async () => {
		const { body } = await getJson("/api/v1/activity");
		const all = body.activities as Activity[];
		const items = onChain(all);
		expect(all.slice(0, items.length)).toEqual(items);
		expect(items).toHaveLength(activities.length);
		items.forEach((item, i) => {
			const row = activities[i]!;
			expect(item.id).toBe(`eip155:1:${row.tx}:${row.log_index}`);
			expect(item.id).toMatch(/^eip155:1:0x[0-9a-f]{64}:\d+$/);
			expect(item.type).toBe("activity");
			expect([item.kind, item.block, item.tx, item.logIndex]).toEqual([row.kind, row.block, row.tx, row.log_index]);
			expect(item.proposal.slug).toBe(proposals.find((p) => p.plugin === row.plugin && p.proposal_id === row.proposal_id)!.slug);
			expect(isChecksummedCaip10(item.member.id)).toBe(true);
		});
	});

	it("references each proposal by its DAOIP-2 id and names the plugin as the member of an execution", async () => {
		const proposalIds = new Map((await list()).map((p) => [p.slug, p.id]));
		const { body } = await getJson("/api/v1/activity");
		for (const item of onChain(body.activities as Activity[])) {
			expect(item.proposal.type).toBe("proposal");
			expect(item.proposal.id).toBe(proposalIds.get(item.proposal.slug));
			const plugin = proposals.find((p) => p.slug === item.proposal.slug)!.plugin;
			const row = activities.find((a) => a.tx === item.tx && a.log_index === item.logIndex)!;
			expect(item.member.id).toBe(`eip155:1:${getAddress(row.member ?? plugin)}`);
			if (item.kind === "executed") expect(item.member.id).toBe(`eip155:1:${getAddress(plugin)}`);
			if (item.kind === "created" || item.kind === "executed") expect(item).not.toHaveProperty("current");
			if (item.kind !== "vote") {
				expect(item).not.toHaveProperty("option");
				expect(item).not.toHaveProperty("weight");
			}
		}
	});

	it("reads D1 with two statements in one batch", async () => {
		const { bindings, prepared, batches } = counting();
		expect((await request("/api/v1/activity", undefined, bindings)).status).toBe(200);
		expect(prepared).toHaveLength(2);
		expect(batches).toEqual([2]);
	});
});
