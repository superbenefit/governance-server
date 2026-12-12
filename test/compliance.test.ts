// DAOIP-2 compliance (#20, docs/PLAN.md §6 "Compliance is tested"): every list
// route's output, against the real history and real IPFS metadata rebuilt
// into D1, goes through the standard's schemas in src/api/daoip2.ts and has
// every id checked against the §6 formats. The routes are reached through the
// URIs of the daoURI document, so the test also proves they dereference.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	ACTIVITY_ID_PATTERN,
	aragonProposalId,
	caip10,
	complianceProblems,
	extensionUriFields,
	isActivityId,
	isChecksummedAddress,
	isChecksummedCaip10,
	isProposalId,
	type ListDocument,
	SNAPSHOT_PROPOSAL_ID_PATTERN,
	SNAPSHOT_VOTE_ID_PATTERN,
	snapshotProposalId,
	snapshotVoteId,
	STANDARD_DAO_URI_FIELDS,
} from "../src/api/daoip2";
import worker from "../src/index";
import { rebuild } from "../src/sync/apply";
import { archive } from "../src/sync/archive";
import { decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { decodeBlock, supportedCid } from "../src/sync/ipfs";
import { parseRpcUrls } from "../src/sync/providers";
import { RpcClient } from "../src/sync/rpc";
import history from "./fixtures/aragon/history.json";
import ipfs from "./fixtures/ipfs/blocks.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
type Json = Record<string, unknown>;
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;
const SYNCED_AT = 1_765_000_000;

const DAO_CID = "QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr";
const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const TX = `0x${"0a".repeat(32)}`;
const SNAPSHOT_HEX = `0x${"5b".repeat(32)}`;

/** The list documents and the daoURI field that points at each one. */
const LISTS: [ListDocument, string][] = [
	["members", "membersURI"],
	["proposals", "proposalsURI"],
	["activity", "activityLogURI"],
	["contracts", "contractsURI"],
];

const documents = new Map<ListDocument, Json>();

async function get(path: string): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

/** The path of an absolute URI the daoURI document gives, which must be on PUBLIC_URL. */
function pathOf(uri: string): string {
	expect(uri.startsWith(env.PUBLIC_URL.replace(/\/+$/, ""))).toBe(true);
	return new URL(uri).pathname;
}

async function getJson(path: string): Promise<Json> {
	const response = await get(path);
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
	return JSON.parse(await response.text()) as Json;
}

/** A deep copy, for the negative cases. */
function copy(doc: Json): Json {
	return JSON.parse(JSON.stringify(doc)) as Json;
}

function fixtureMetadata(): [string, string][] {
	const out: [string, string][] = [];
	for (const [cid, block] of Object.entries(ipfs.blocks as Record<string, string>)) {
		const content = decodeBlock(supportedCid(cid)!, Uint8Array.from(atob(block), (c) => c.charCodeAt(0)));
		if (content.status !== "file") throw new Error(`fixture block ${cid} is not a file`);
		out.push([cid, new TextDecoder().decode(content.bytes)]);
	}
	out.push([GCP_CID, JSON.stringify({ name: "General Circle", description: "", processKey: "GCP", links: [] })]);
	if (!out.some(([cid]) => cid === DAO_CID)) out.push([DAO_CID, JSON.stringify({ name: "SuperBenefit", description: "A purpose-aligned network", links: [] })]);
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
		db.prepare("DELETE FROM names"),
		...fixtureMetadata().map(([cid, json]) => db.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, json, SYNCED_AT)),
	]);
	await rebuild(db);
	await db.prepare("UPDATE sync_state SET cursor_block = ?, last_run_at = ?, last_error = NULL").bind(LAST, SYNCED_AT).run();
	// The real archive step at F = LAST, timed before GCP-1's end date: the Admin
	// proposals are archived with their activities and GCP-1 stays OPEN, so
	// the documents hold both kinds. Neither needs an RPC read.
	const client = new RpcClient(parseRpcUrls("https://ethereum-rpc.publicnode.com"), {
		fetch: () => Promise.reject(new Error("no RPC read expected")),
	});
	expect(await archive(client, db, { number: LAST, hash: `0x${"00".repeat(32)}`, timestamp: 1_796_800_000 })).toBe(4);

	const dao = await getJson("/api/v1/dao");
	documents.set("dao", dao);
	for (const [kind, field] of LISTS) documents.set(kind, await getJson(pathOf(String(dao[field]))));
});

function doc(kind: ListDocument): Json {
	const value = documents.get(kind);
	if (!value) throw new Error(`${kind} was not fetched`);
	return value;
}

function list(kind: ListDocument, key: string): Json[] {
	return doc(kind)[key] as Json[];
}

describe("every list route complies with DAOIP-2", () => {
	it.each(["dao", "members", "proposals", "activity", "contracts"] as const)("%s passes the standard schema, has no empty field and only §6 ids", (kind) => {
		expect(complianceProblems(kind, doc(kind))).toEqual([]);
	});

	it("includes the legacy Snapshot records", () => {
		const legacy = list("proposals", "proposals").filter((p) => p.source === "snapshot");
		expect(legacy.map((p) => p.slug)).toEqual(Array.from({ length: 16 }, (_, i) => `${i + 1}-L`));
		expect(list("activity", "activities").filter((a) => SNAPSHOT_VOTE_ID_PATTERN.test(String(a.id)))).toHaveLength(101);
	});

	it("checks real, non-empty lists", () => {
		expect(list("members", "members").length).toBeGreaterThan(0);
		expect(list("proposals", "proposals").length).toBeGreaterThan(0);
		expect(list("activity", "activities").length).toBeGreaterThan(0);
		expect(list("activity", "activities").some((a) => String(a.id).startsWith("eip155:"))).toBe(true);
		expect(list("contracts", "contracts").length).toBeGreaterThan(0);
		expect(list("proposals", "proposals").some((p) => (p.calls as unknown[]).length > 0)).toBe(true);
	});

	it("serves open and archived proposals, and activities only for archived ones", () => {
		const onChain = list("proposals", "proposals").filter((p) => p.source === "aragon");
		expect(onChain.map((p) => [p.slug, p.status])).toEqual([
			["ADMIN-1", "EXECUTED"],
			["ADMIN-2", "EXECUTED"],
			["ADMIN-3", "EXECUTED"],
			["GCP-1", "OPEN"],
			["ADMIN-4", "EXECUTED"],
		]);
		expect(onChain.find((p) => p.slug === "GCP-1")).not.toHaveProperty("tally");
		const slugs = list("activity", "activities").map((a) => (a.proposal as Json).slug);
		expect(slugs).not.toContain("GCP-1");
		expect(new Set(slugs.filter((s) => !String(s).endsWith("-L")))).toEqual(new Set(["ADMIN-1", "ADMIN-2", "ADMIN-3", "ADMIN-4"]));
		for (const item of list("proposals", "proposals")) expect(item).not.toHaveProperty("executable");
	});

	it("gives every member, contract, proposal and activity id in its §6 format", () => {
		for (const m of list("members", "members")) expect(isChecksummedCaip10(String(m.id)), String(m.id)).toBe(true);
		for (const c of list("contracts", "contracts")) expect(isChecksummedCaip10(String(c.id)), String(c.id)).toBe(true);
		for (const p of list("proposals", "proposals")) {
			expect(String(p.id)).toMatch(p.source === "snapshot" ? SNAPSHOT_PROPOSAL_ID_PATTERN : /^eip155:1:0x[0-9a-fA-F]{40}\?proposalId=(0|[1-9][0-9]*)$/);
			expect(isProposalId(String(p.id))).toBe(true);
			for (const call of p.calls as Json[]) {
				expect(isChecksummedAddress(String(call.from))).toBe(true);
				expect(isChecksummedAddress(String(call.to))).toBe(true);
			}
		}
		const proposalIds = new Set(list("proposals", "proposals").map((p) => p.id));
		for (const a of list("activity", "activities")) {
			expect(String(a.id)).toMatch(String(a.id).startsWith("eip155:") ? ACTIVITY_ID_PATTERN : SNAPSHOT_VOTE_ID_PATTERN);
			expect(proposalIds.has((a.proposal as Json).id)).toBe(true);
			expect(isChecksummedCaip10(String((a.member as Json).id))).toBe(true);
		}
	});

	it("gives absolute daoURI fields on PUBLIC_URL for every standard document", () => {
		const dao = doc("dao");
		for (const field of STANDARD_DAO_URI_FIELDS) expect(pathOf(String(dao[field]))).toMatch(/^\/api\/v1\//);
	});
});

describe("URI-suffix rule (§6 Extensions)", () => {
	it("has exactly bodiesURI, statusURI and documentsURI as extension URIs", () => {
		expect(extensionUriFields(doc("dao"))).toEqual([
			{ field: "bodiesURI", key: "bodies" },
			{ field: "statusURI", key: "status" },
			{ field: "documentsURI", key: "documents" },
		]);
	});

	it("dereferences each extension URI to a JSON-LD object holding the key without the suffix", async () => {
		const dao = doc("dao");
		for (const { field, key } of extensionUriFields(dao)) {
			const body = await getJson(pathOf(String(dao[field])));
			expect(body, field).toHaveProperty(key);
			expect(body["@context"], field).toBe("https://www.daostar.org/schemas");
		}
		const bodies = await getJson("/api/v1/bodies");
		expect(Array.isArray(bodies.bodies)).toBe(true);
		const status = await getJson("/api/v1/status");
		expect(typeof status.status).toBe("object");
		const documents = await getJson("/api/v1/documents");
		expect(Array.isArray(documents.documents)).toBe(true);
	});
});

describe("the compliance check fails on broken documents", () => {
	it("fails on a member id that is not checksummed", () => {
		const members = copy(doc("members"));
		const first = (members.members as Json[])[0]!;
		first.id = String(first.id).toLowerCase();
		const problems = complianceProblems("members", members);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/^id: \$\.members\[0\]\.id = "eip155:1:0x[0-9a-f]{40}" is not a checksummed CAIP-10 id$/);
	});

	it("fails on a null field and on an empty string field", () => {
		const proposals = copy(doc("proposals"));
		(proposals.proposals as Json[])[0]!.discussionURI = null;
		expect(complianceProblems("proposals", proposals)).toContain("empty: $.proposals[0].discussionURI");

		const contracts = copy(doc("contracts"));
		(contracts.contracts as Json[])[0]!.description = "";
		expect(complianceProblems("contracts", contracts)).toContain("empty: $.contracts[0].description");

		const members = copy(doc("members"));
		(members.members as Json[])[0]!.ensName = null;
		expect(complianceProblems("members", members)).toEqual(["empty: $.members[0].ensName"]);
	});

	it("fails on a wrong @context", () => {
		const dao = copy(doc("dao"));
		dao["@context"] = "https://www.daostar.org/schemas";
		expect(complianceProblems("dao", dao).some((p) => p.startsWith("schema: $.@context"))).toBe(true);

		for (const kind of ["members", "proposals", "activity", "contracts"] as const) {
			const broken = copy(doc(kind));
			broken["@context"] = "http://www.daostar.org/schemas";
			expect(complianceProblems(kind, broken).some((p) => p.startsWith("schema: $.@context")), kind).toBe(true);
		}
	});

	it("fails on a wrong id format in every id position", () => {
		const activity = copy(doc("activity"));
		const a = (activity.activities as Json[])[0]!;
		a.id = String(a.id).toUpperCase().replace("EIP155", "eip155");
		(a.member as Json).id = String((a.member as Json).id).toLowerCase();
		(a.proposal as Json).id = "GCP-1";
		expect(complianceProblems("activity", activity)).toHaveLength(3);

		const proposals = copy(doc("proposals"));
		const p = (proposals.proposals as Json[]).find((item) => (item.calls as unknown[]).length > 0)!;
		const call = (p.calls as Json[])[0]!;
		call.to = caip10(String(call.to));
		call.from = String(call.from).toLowerCase();
		expect(complianceProblems("proposals", proposals).filter((line) => line.startsWith("id:"))).toHaveLength(2);

		const dao = copy(doc("dao"));
		dao.members = [];
		dao.membersURI = "/api/v1/members";
		expect(complianceProblems("dao", dao)).toEqual(expect.arrayContaining(["reserved: $.members is defined by a DAOIP", "uri: $.membersURI is not an absolute URI"]));
	});
});

describe("§6 id formats", () => {
	it("accepts an Aragon proposal id with a decimal on-chain id", () => {
		expect(isProposalId(aragonProposalId(GCP, "0"))).toBe(true);
		expect(isProposalId(aragonProposalId(GCP, "12"))).toBe(true);
		expect(isProposalId(`${caip10(GCP)}?proposalId=115792089237316195423570985008687907853269984665640564039457584007913129639935`)).toBe(true);
	});

	it("rejects malformed Aragon proposal ids", () => {
		expect(isProposalId(`eip155:1:${GCP}?proposalId=1`)).toBe(false); // lowercase address
		expect(isProposalId(`${caip10(GCP)}?proposalId=01`)).toBe(false);
		expect(isProposalId(`${caip10(GCP)}?proposalId=0x1`)).toBe(false);
		expect(isProposalId(`${caip10(GCP)}?proposalId=`)).toBe(false);
		expect(isProposalId(`eip155:5:${caip10(GCP).slice(9)}?proposalId=1`)).toBe(false);
	});

	it("accepts an on-chain activity id eip155:1:<tx>:<logIndex>", () => {
		expect(isActivityId(`eip155:1:${TX}:0`)).toBe(true);
		expect(isActivityId(`eip155:1:${TX}:187`)).toBe(true);
		expect(isActivityId(`eip155:1:${TX}:07`)).toBe(false);
		expect(isActivityId(`eip155:1:${TX.toUpperCase().replace("0X", "0x")}:1`)).toBe(false);
		expect(isActivityId(`eip155:1:${TX.slice(0, -2)}:1`)).toBe(false);
		expect(isActivityId(`eip155:1:${TX}`)).toBe(false);
	});

	it("accepts Snapshot proposal and vote ids", () => {
		expect(snapshotProposalId(SNAPSHOT_HEX)).toBe(`https://snapshot.org/#/superbenefit.eth?proposalId=${SNAPSHOT_HEX}`);
		expect(snapshotVoteId(SNAPSHOT_HEX)).toBe(`https://snapshot.org/#/superbenefit.eth?voteId=${SNAPSHOT_HEX}`);
		expect(isProposalId(snapshotProposalId(SNAPSHOT_HEX))).toBe(true);
		expect(isActivityId(snapshotVoteId(SNAPSHOT_HEX))).toBe(true);
		const cid = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";
		expect(isProposalId(snapshotProposalId(cid))).toBe(true);
		expect(isActivityId(snapshotVoteId(cid))).toBe(true);
	});

	it("keeps Snapshot proposal and vote ids apart and on the superbenefit.eth space", () => {
		expect(isProposalId(snapshotVoteId(SNAPSHOT_HEX))).toBe(false);
		expect(isActivityId(snapshotProposalId(SNAPSHOT_HEX))).toBe(false);
		expect(isProposalId(`https://snapshot.org/#/other.eth?proposalId=${SNAPSHOT_HEX}`)).toBe(false);
		expect(isProposalId(`https://snapshot.org/#/superbenefit.eth?proposalId=`)).toBe(false);
		expect(isProposalId(`https://snapshot.org/#/superbenefit.eth?proposalId=${SNAPSHOT_HEX}&x=1`)).toBe(false);
	});

	it("rejects a lowercase CAIP-10 address", () => {
		expect(isChecksummedCaip10(`eip155:1:${GCP}`)).toBe(false);
		expect(isChecksummedCaip10(caip10(GCP))).toBe(true);
		expect(complianceProblems("contracts", { "@context": "https://www.daostar.org/schemas", contracts: [{ id: `eip155:1:${GCP}` }] })).toEqual([
			`id: $.contracts[0].id = "eip155:1:${GCP}" is not a checksummed CAIP-10 id`,
		]);
	});
});
