import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, stringToHex } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { multisigAbi, tokenVotingAbi } from "../abi";
import { PROPOSALS_QUERY } from "../src/api/proposals";
import { rebuild } from "../src/sync/apply";
import { archive, archiveStatements, finalRecord } from "../src/sync/archive";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { decodeBlock, supportedCid } from "../src/sync/ipfs";
import { deriveActivities } from "../src/sync/proposals";
import { parseRpcUrls } from "../src/sync/providers";
import { type Pin, RpcClient } from "../src/sync/rpc";
import history from "./fixtures/aragon/history.json";
import ipfs from "./fixtures/ipfs/blocks.json";

// The archive step (docs/PLAN.md §4 "Archiving") over the real sb.dao.eth
// history plus synthetic proposals, with a mock RPC answering TokenVoting's
// getProposal and hasSucceeded.

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";
/** A stored proposal metadata CID. */
const TITLED = "QmTitled00000000000000000000000000000000000000";

/** F: after every synthetic proposal's end date except the one that is still open. */
const F = LAST + 1_000;
const T_F = 1_802_000_000;
const PIN: Pin = { number: F, hash: `0x${"ab".repeat(32)}`, timestamp: T_F };

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const timeOf = (block: number) => BLOCKS[String(block)]?.timestamp ?? 1_800_000_000 + block;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: timeOf(Number(log.blockNumber)) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

let nextLog = 1_000;
function event(abi: readonly unknown[], eventName: string, args: Record<string, unknown>, address: string, at: { block: number; tx?: number }): TimedEvent {
	const abiEvent = (abi as AbiEvent[]).find((item) => item.type === "event" && item.name === eventName) as AbiEvent;
	const topics = encodeEventTopics({ abi: [abiEvent], eventName, args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const logIndex = nextLog++;
	const raw: RawLog = {
		address,
		topics,
		data: encodeAbiParameters(body, body.map((input) => args[input.name as string])),
		blockNumber: hex(at.block),
		blockHash: pad(hex(at.block)),
		transactionHash: pad(hex(at.tx ?? at.block * 10_000 + logIndex)),
		logIndex: hex(logIndex),
	};
	return decodeTimed([timed(raw)])[0] as TimedEvent;
}

const created = (plugin: string, id: bigint, block: number, opts: { endDate?: bigint; cid?: string; tx?: number } = {}) =>
	event(
		tokenVotingAbi,
		"ProposalCreated",
		{
			proposalId: id,
			creator: A,
			startDate: 1_800_000_000n,
			endDate: opts.endDate ?? 1_801_000_000n,
			metadata: stringToHex(`ipfs://${opts.cid ?? TITLED}`),
			actions: [],
			allowFailureMap: 0n,
		},
		plugin,
		{ block, tx: opts.tx },
	);
const approved = (id: bigint, approver: string, block: number) => event(multisigAbi, "Approved", { proposalId: id, approver }, GCP, { block });
const executed = (plugin: string, id: bigint, block: number) => event(multisigAbi, "ProposalExecuted", { proposalId: id }, plugin, { block });
const vote = (id: bigint, voter: string, option: number, block: number, tx?: number) =>
	event(tokenVotingAbi, "VoteCast", { proposalId: id, voter, voteOption: option, votingPower: 1_000n }, SBP, { block, tx });
const minApprovals = (value: number, block: number) => event(multisigAbi, "MultisigSettingsUpdated", { onlyListed: true, minApprovals: value }, GCP, { block });

/** The real metadata files, GCP's plugin metadata (not in the fixture) and TITLED. */
function metadata(): [string, string | null][] {
	const out: [string, string | null][] = [];
	for (const [cid, block] of Object.entries(ipfs.blocks as Record<string, string>)) {
		const content = decodeBlock(supportedCid(cid)!, Uint8Array.from(atob(block), (c) => c.charCodeAt(0)));
		if (content.status !== "file") throw new Error(`fixture block ${cid} is not a file`);
		out.push([cid, new TextDecoder().decode(content.bytes)]);
	}
	out.push([GCP_CID, JSON.stringify({ name: "General Circle", processKey: "GCP" })]);
	out.push([TITLED, JSON.stringify({ title: "Titled", summary: "S", description: "<p>D</p>" })]);
	return out;
}

const INSERT_EVENT = "INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** Stores the history plus `extra` and the metadata (without the CIDs in `skip`), then rebuilds. */
async function setup(extra: TimedEvent[], options: { skip?: string[]; undecodable?: string[] } = {}) {
	const rows = metadata().filter(([cid]) => !options.skip?.includes(cid));
	for (const cid of options.undecodable ?? []) rows.push([cid, null]);
	await env.DB.batch([
		...[...HISTORY, ...extra].map((e) => env.DB.prepare(INSERT_EVENT).bind(e.block, e.time, e.log_index, e.tx, e.address, e.name, e.args, e.topics, e.data)),
		...rows.map(([cid, json]) => env.DB.prepare("INSERT OR REPLACE INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, json, 1)),
	]);
	await rebuild(env.DB);
}

interface TokenVotingState {
	executed?: boolean;
	tally: [bigint, bigint, bigint];
	hasSucceeded: boolean;
}

/** A client whose only provider answers TokenVoting's getProposal and hasSucceeded from `state`, by proposal id. */
function mockClient(state: Record<string, TokenVotingState> = {}) {
	const calls: { to: string; fn: string; id: string; block: string }[] = [];
	const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ to: string; data: Hex }, string] };
		if (method !== "eth_call") throw new Error(`unexpected ${method}`);
		const { functionName, args } = decodeFunctionData({ abi: tokenVotingAbi, data: params[0].data });
		const proposalId = String(args?.[0]);
		calls.push({ to: params[0].to.toLowerCase(), fn: functionName, id: proposalId, block: params[1] });
		const s = state[proposalId];
		if (!s) return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } });
		const result =
			functionName === "hasSucceeded"
				? encodeFunctionResult({ abi: tokenVotingAbi, functionName, result: s.hasSucceeded })
				: encodeFunctionResult({
						abi: tokenVotingAbi,
						functionName: "getProposal",
						result: [
							false,
							s.executed ?? false,
							{ votingMode: 2, supportThreshold: 500_000, startDate: 1_800_000_000n, endDate: 1_801_000_000n, snapshotTimepoint: 1n, minVotingPower: 1n },
							{ abstain: s.tally[0], yes: s.tally[1], no: s.tally[2] },
							[],
							0n,
							{ target: SBP, operation: 0 },
						],
					} as never);
		return Response.json({ jsonrpc: "2.0", id, result });
	};
	return { client: new RpcClient(parseRpcUrls("https://ethereum-rpc.publicnode.com"), { fetch }), calls };
}

type Row = { slug: string; status: string; tally: string | null; executed_tx: string | null; title: string | null };
const rows = async () => (await env.DB.prepare("SELECT slug, status, tally, executed_tx, title, plugin, proposal_id FROM proposals ORDER BY slug").all<Row>()).results;
const row = async (slug: string) => (await rows()).find((r) => r.slug === slug);
const activities = async (plugin: string, id: string) =>
	(
		await env.DB.prepare("SELECT kind, member, option, current, block, log_index FROM activities WHERE plugin = ? AND proposal_id = ? ORDER BY block, log_index")
			.bind(plugin, id)
			.all()
	).results;

beforeEach(async () => {
	await env.DB.batch(["events", "metadata", "dao", "plugins", "members", "permissions", "proposals", "activities"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("Admin", () => {
	it("archives every Admin proposal EXECUTED with no tally, on the first run, with no RPC read", async () => {
		await setup([]);
		const { client, calls } = mockClient();
		await archive(client, env.DB, PIN);
		for (const slug of ["ADMIN-1", "ADMIN-2", "ADMIN-3", "ADMIN-4"]) {
			expect(await row(slug)).toMatchObject({ status: "EXECUTED", tally: null, executed_tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
		}
		expect(calls).toEqual([]);
		const admin1 = (await rows()).find((r) => r.slug === "ADMIN-1") as Row & { proposal_id: string };
		expect((await activities(ADMIN, admin1.proposal_id)).map((a) => a.kind)).toEqual(["created", "executed"]);
	});
});

describe("Multisig", () => {
	it("EXECUTED with ProposalExecuted; tally counts Approved against the minApprovals in force at creation", async () => {
		await setup([created(GCP, 7n, LAST + 10), approved(7n, A, LAST + 11), approved(7n, B, LAST + 12), minApprovals(1, LAST + 13), executed(GCP, 7n, LAST + 14)]);
		const { client, calls } = mockClient();
		await archive(client, env.DB, PIN);
		const gcp2 = await row("GCP-2");
		expect(gcp2).toMatchObject({ status: "EXECUTED", title: "Titled" });
		// GCP is 3 of 6 when GCP-2 is created; the later change to 1 does not count.
		expect(JSON.parse(gcp2!.tally!)).toEqual({ approvals: "2", minApprovals: "3" });
		expect(gcp2!.executed_tx).toMatch(/^0x/);
		expect((await activities(GCP, "7")).map((a) => a.kind)).toEqual(["created", "approval", "approval", "executed"]);
		expect(calls).toEqual([]);
	});

	it("EXPIRED without ProposalExecuted once its end date is before t(F), with no read", async () => {
		await setup([created(GCP, 8n, LAST + 10), approved(8n, C, LAST + 11)]);
		const { client, calls } = mockClient();
		await archive(client, env.DB, PIN);
		expect(await row("GCP-2")).toMatchObject({ status: "EXPIRED", executed_tx: null });
		expect(JSON.parse((await row("GCP-2"))!.tally!)).toEqual({ approvals: "1", minApprovals: "3" });
		// The real GCP-1 ended long before t(F) and was never executed.
		expect(await row("GCP-1")).toMatchObject({ status: "EXPIRED" });
		expect(calls).toEqual([]);
	});

	it("keeps a proposal whose end date is after t(F) and that is not executed OPEN", async () => {
		await setup([created(GCP, 9n, LAST + 10, { endDate: BigInt(T_F + 1) })]);
		const { client } = mockClient();
		await archive(client, env.DB, PIN);
		expect(await row("GCP-2")).toMatchObject({ status: "OPEN", tally: null });
		expect(await activities(GCP, "9")).toEqual([]);
	});
});

describe("TokenVoting", () => {
	it("ACCEPTED when hasSucceeded, REJECTED when not, EXECUTED with ProposalExecuted; tally from getProposal; one read at F each", async () => {
		await setup([
			created(SBP, 1n, LAST + 10),
			vote(1n, A, 2, LAST + 11),
			created(SBP, 2n, LAST + 20),
			vote(2n, B, 3, LAST + 21),
			created(SBP, 3n, LAST + 30),
			executed(SBP, 3n, LAST + 31),
		]);
		const { client, calls } = mockClient({
			"1": { tally: [0n, 10n, 1n], hasSucceeded: true },
			"2": { tally: [5n, 1n, 20n], hasSucceeded: false },
			"3": { executed: true, tally: [0n, 30n, 0n], hasSucceeded: true },
		});
		await archive(client, env.DB, PIN);
		expect(await row("SBP-1")).toMatchObject({ status: "ACCEPTED", executed_tx: null });
		expect(JSON.parse((await row("SBP-1"))!.tally!)).toEqual({ abstain: "0", yes: "10", no: "1" });
		expect(await row("SBP-2")).toMatchObject({ status: "REJECTED" });
		expect(JSON.parse((await row("SBP-2"))!.tally!)).toEqual({ abstain: "5", yes: "1", no: "20" });
		expect(await row("SBP-3")).toMatchObject({ status: "EXECUTED", executed_tx: expect.stringMatching(/^0x/) });
		expect(JSON.parse((await row("SBP-3"))!.tally!)).toEqual({ abstain: "0", yes: "30", no: "0" });
		// Each proposal is read once, at F: getProposal then hasSucceeded.
		expect(calls).toEqual(
			["1", "2", "3"].flatMap((id) => [
				{ to: SBP, fn: "getProposal", id, block: hex(F) },
				{ to: SBP, fn: "hasSucceeded", id, block: hex(F) },
			]),
		);
	});

	it("keeps every vote, marks only each voter's latest current, and matches a creator's VoteCast logged before ProposalCreated", async () => {
		await setup([vote(4n, A, 2, LAST + 10, 77), created(SBP, 4n, LAST + 10, { tx: 77 }), vote(4n, A, 3, LAST + 11), vote(4n, B, 2, LAST + 12)]);
		const { client } = mockClient({ "4": { tally: [0n, 1n, 1n], hasSucceeded: false } });
		await archive(client, env.DB, PIN);
		expect(await activities(SBP, "4")).toMatchObject([
			{ kind: "vote", member: A, option: "2", current: 0 },
			{ kind: "created", member: A, current: null },
			{ kind: "vote", member: A, option: "3", current: 1 },
			{ kind: "vote", member: B, option: "2", current: 1 },
		]);
	});

	it("an ACCEPTED proposal executed after archiving stays ACCEPTED; later runs and rebuilds change nothing and read nothing", async () => {
		await setup([created(SBP, 1n, LAST + 10), vote(1n, A, 2, LAST + 11)]);
		await archive(mockClient({ "1": { tally: [0n, 10n, 0n], hasSucceeded: true } }).client, env.DB, PIN);
		const before = { rows: await rows(), activities: await activities(SBP, "1") };
		expect(before.rows.find((r) => r.slug === "SBP-1")).toMatchObject({ status: "ACCEPTED" });

		const late = executed(SBP, 1n, F + 10);
		await env.DB.prepare(INSERT_EVENT).bind(late.block, late.time, late.log_index, late.tx, late.address, late.name, late.args, late.topics, late.data).run();
		await rebuild(env.DB);
		const { client, calls } = mockClient({ "1": { executed: true, tally: [0n, 99n, 0n], hasSucceeded: true } });
		expect(await archive(client, env.DB, { ...PIN, number: F + 20 })).toBe(0);
		expect(calls).toEqual([]);
		expect(await rows()).toEqual(before.rows);
		expect(await activities(SBP, "1")).toEqual(before.activities);
	});
});

describe("metadata", () => {
	it("does not archive a finished proposal while its own metadata is pending", async () => {
		const pending = "QmPending0000000000000000000000000000000000000";
		await setup([created(GCP, 8n, LAST + 10, { cid: pending })]);
		await archive(mockClient().client, env.DB, PIN);
		expect(await row("GCP-2")).toMatchObject({ status: "OPEN" });
		expect(await activities(GCP, "8")).toEqual([]);
	});

	it("does not archive a finished proposal while its plugin's metadata is pending", async () => {
		await setup([created(GCP, 8n, LAST + 10)], { skip: [GCP_CID] });
		await archive(mockClient().client, env.DB, PIN);
		const open = (await rows()).filter((r) => r.status === "OPEN").map((r) => r.slug);
		expect(open).toEqual([`${GCP}-1`, `${GCP}-2`]);
	});

	it("archives with metadata recorded as undecodable, own or plugin's, the plugin's address as prefix", async () => {
		const broken = "QmBroken00000000000000000000000000000000000000";
		await setup([created(GCP, 8n, LAST + 10, { cid: broken })], { skip: [GCP_CID], undecodable: [GCP_CID, broken] });
		await archive(mockClient().client, env.DB, PIN);
		expect(await row(`${GCP}-2`)).toMatchObject({ status: "EXPIRED", title: null });
		expect(await row(`${GCP}-1`)).toMatchObject({ status: "EXPIRED" });
	});
});

describe("writes", () => {
	it("a failure during the batch leaves neither the archived row nor any of its activities written", async () => {
		await setup([created(GCP, 7n, LAST + 10), approved(7n, A, LAST + 11), executed(GCP, 7n, LAST + 12)]);
		const events = (await env.DB.prepare("SELECT * FROM events ORDER BY block, log_index").all<TimedEvent>()).results;
		const id = { plugin: GCP as Hex, proposal_id: "7" };
		const record = finalRecord({ ...id, slug: "GCP-2", end_date: 1_801_000_000, kind: "multisig", supported: 1, pending: 0 }, events);
		expect(record.activities).toEqual(deriveActivities(events, [id]));
		// The last activity collides with an existing row's key, so the batch fails.
		const last = record.activities.at(-1)!;
		await env.DB.prepare("INSERT INTO activities (kind, plugin, proposal_id, block, time, tx, log_index) VALUES ('created', ?, '1', ?, 1, '0x00', ?)")
			.bind(GCP, last.block, last.log_index)
			.run();
		await expect(env.DB.batch(archiveStatements(env.DB, record))).rejects.toThrow();
		expect(await row("GCP-2")).toMatchObject({ status: "OPEN", tally: null, executed_tx: null });
		expect(await activities(GCP, "7")).toEqual([]);
	});
});

describe("after a rebuild", () => {
	it("an open proposal re-inserted by the rebuild is still listed in creation order, before a later archived one", async () => {
		await setup([created(GCP, 9n, LAST + 10, { endDate: BigInt(T_F + 1) }), created(SBP, 1n, LAST + 20)]);
		await archive(mockClient({ "1": { tally: [0n, 1n, 0n], hasSucceeded: true } }).client, env.DB, PIN);
		await rebuild(env.DB);
		const rowidOrder = (await env.DB.prepare("SELECT slug FROM proposals ORDER BY rowid").all<{ slug: string }>()).results.map((r) => r.slug);
		expect(rowidOrder.indexOf("GCP-2")).toBeGreaterThan(rowidOrder.indexOf("SBP-1"));
		const listed = (await env.DB.prepare(PROPOSALS_QUERY).all<{ slug: string; status: string }>()).results;
		expect(listed.map((r) => [r.slug, r.status])).toEqual([
			["ADMIN-1", "EXECUTED"],
			["ADMIN-2", "EXECUTED"],
			["ADMIN-3", "EXECUTED"],
			["GCP-1", "EXPIRED"],
			["ADMIN-4", "EXECUTED"],
			["GCP-2", "OPEN"],
			["SBP-1", "ACCEPTED"],
		]);
	});
});
