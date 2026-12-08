import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, stringToHex, toFunctionSelector } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { multisigAbi, tokenVotingAbi } from "../abi";
import { derive, rebuild } from "../src/sync/apply";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { MULTICALL3_ADDRESS, multicall3Abi } from "../src/sync/multicall";
import { parseRpcUrls } from "../src/sync/providers";
import { type Pin, RpcClient } from "../src/sync/rpc";
import {
	type MultisigProposal,
	type ReadCandidate,
	type TokenVotingProposal,
	executeCall,
	isSettled,
	multisigStatus,
	planReads,
	readProposals,
	readTargets,
	tokenVotingStatus,
} from "../src/sync/status";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2" as const;
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020" as const;
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8" as const;
const A = "0x00000000000000000000000000000000000000a1";

const START = 1_800_000_000;
const END = 1_801_209_600;

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const timeOf = (block: number) => BLOCKS[String(block)]?.timestamp ?? 1_800_000_000 + block;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: timeOf(Number(log.blockNumber)) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

let nextLog = 0;
/** A synthetic ProposalCreated encoded with viem from the vendored ABI and decoded like a real log. */
function created(plugin: string, id: bigint, block = LAST + 100): TimedEvent {
	const abi = plugin === GCP ? multisigAbi : tokenVotingAbi;
	const abiEvent = (abi as readonly unknown[] as AbiEvent[]).find((item) => item.type === "event" && item.name === "ProposalCreated") as AbiEvent;
	const args: Record<string, unknown> = {
		proposalId: id,
		creator: A,
		startDate: BigInt(START),
		endDate: BigInt(END),
		metadata: stringToHex("ipfs://QmTitleless000000000000000000000000000000000"),
		actions: [],
		allowFailureMap: 0n,
	};
	const topics = encodeEventTopics({ abi: [abiEvent], eventName: "ProposalCreated", args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const logIndex = 1_000 + nextLog++;
	const raw: RawLog = {
		address: plugin,
		topics,
		data: encodeAbiParameters(body, body.map((input) => args[input.name as string])),
		blockNumber: hex(block),
		blockHash: pad(hex(block)),
		transactionHash: pad(hex(block * 10_000 + logIndex)),
		logIndex: hex(logIndex),
	};
	return decodeTimed([timed(raw)])[0] as TimedEvent;
}

const pin = (timestamp: number): Pin => ({ number: 26_700_000, hash: pad("0xf"), timestamp });

// --- A mock chain answering aggregate3 sub-calls per (plugin, function, proposal id). ---
// Like a real aggregate3, a sub-call that succeeds keeps its effects for the
// sub-calls after it in the same eth_call: a successful execute marks the
// proposal executed, and one that spends the treasury empties it. Every
// eth_call starts again from the state at F.

type Sub = { target: Hex; allowFailure: boolean; callData: Hex };
type Answer = { success: boolean; returnData: Hex };
interface ChainState {
	multisig: Map<string, MultisigProposal & { hasSucceeded: boolean }>;
	tokenVoting: Map<string, TokenVotingProposal & { hasSucceeded: boolean; executeReverts: boolean; spendsTreasury?: boolean }>;
}
interface SeenCall {
	target: Hex;
	functionName: string;
	id: string;
	selector: Hex;
}

const providers = parseRpcUrls(env.RPC_URLS);

function mockChain(state: ChainState) {
	const seen: SeenCall[] = [];
	let requests = 0;
	let executedInCall = new Set<string>();
	let treasurySpent = false;
	const answer = (sub: Sub): Answer => {
		const target = sub.target.toLowerCase();
		const abi = target === GCP ? multisigAbi : tokenVotingAbi;
		const { functionName, args } = decodeFunctionData({ abi, data: sub.callData });
		const id = String((args as readonly bigint[])[0]);
		seen.push({ target: target as Hex, functionName, id, selector: sub.callData.slice(0, 10) as Hex });
		if (target === GCP) {
			const p = state.multisig.get(id);
			if (!p) return { success: false, returnData: "0x" };
			if (functionName === "hasSucceeded") return { success: true, returnData: encodeFunctionResult({ abi: multisigAbi, functionName, result: p.hasSucceeded }) };
			if (functionName === "getProposal") {
				return {
					success: true,
					returnData: encodeFunctionResult({
						abi: multisigAbi,
						functionName,
						result: [
							p.executed,
							p.approvals,
							{ minApprovals: p.minApprovals, snapshotBlock: 1n, startDate: p.startDate, endDate: p.endDate },
							[],
							0n,
							{ target: A, operation: 0 },
						],
					}),
				};
			}
			return { success: false, returnData: "0x" };
		}
		const p = state.tokenVoting.get(id);
		if (!p) return { success: false, returnData: "0x" };
		if (functionName === "hasSucceeded") return { success: true, returnData: encodeFunctionResult({ abi: tokenVotingAbi, functionName, result: p.hasSucceeded }) };
		if (functionName === "execute") {
			if (p.executeReverts || p.executed || executedInCall.has(id) || (p.spendsTreasury && treasurySpent)) return { success: false, returnData: "0x08c379a0" };
			executedInCall.add(id);
			if (p.spendsTreasury) treasurySpent = true;
			return { success: true, returnData: "0x" };
		}
		if (functionName === "getProposal") {
			return {
				success: true,
				returnData: encodeFunctionResult({
					abi: tokenVotingAbi,
					functionName,
					result: [
						!(p.executed || executedInCall.has(id)),
						p.executed || executedInCall.has(id),
						{ votingMode: 2, supportThreshold: 500_000, startDate: p.startDate, endDate: p.endDate, snapshotTimepoint: 1n, minVotingPower: 1n },
						p.tally,
						[],
						0n,
						{ target: A, operation: 0 },
					],
				}),
			};
		}
		return { success: false, returnData: "0x" };
	};
	const fetch = async (_url: string, init?: RequestInit) => {
		requests++;
		const request = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }, Hex] };
		expect(request.params[0].to).toBe(MULTICALL3_ADDRESS);
		const { args } = decodeFunctionData({ abi: multicall3Abi, data: request.params[0].data });
		executedInCall = new Set();
		treasurySpent = false;
		const result = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: (args[0] as readonly Sub[]).map(answer) });
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	};
	return { client: new RpcClient(providers, { fetch }), seen, requests: () => requests };
}

const multisig = (over: Partial<MultisigProposal & { hasSucceeded: boolean }> = {}) => ({
	executed: false,
	approvals: 1,
	minApprovals: 3,
	startDate: BigInt(START),
	endDate: BigInt(END),
	hasSucceeded: false,
	...over,
});
const tokenVoting = (over: Partial<TokenVotingProposal & { hasSucceeded: boolean; executeReverts: boolean; spendsTreasury: boolean }> = {}) => ({
	executed: false,
	startDate: BigInt(START),
	endDate: BigInt(END),
	tally: { abstain: 1n, yes: 20n, no: 3n },
	hasSucceeded: false,
	executeReverts: false,
	...over,
});

// --- The D1 setup: the real history plus synthetic proposals, rebuilt. ---

async function writeEvents(events: readonly TimedEvent[], reads: unknown[][] = []) {
	await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM metadata"), env.DB.prepare("DELETE FROM proposal_reads")]);
	await env.DB.batch([
		...events.map((e) =>
			env.DB.prepare("INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
				e.block,
				e.time,
				e.log_index,
				e.tx,
				e.address,
				e.name,
				e.args,
				e.topics,
				e.data,
			),
		),
		...reads.map((r) => env.DB.prepare("INSERT INTO proposal_reads (plugin, proposal_id, status, executable, tally, read_block) VALUES (?, ?, ?, ?, ?, ?)").bind(...r)),
	]);
}
const readsTable = async () => (await env.DB.prepare("SELECT * FROM proposal_reads ORDER BY plugin, proposal_id").all()).results;
const proposalsTable = async () => (await env.DB.prepare("SELECT * FROM proposals ORDER BY plugin, proposal_id").all()).results;

const GCP_1 = derive(HISTORY, new Map()).proposals.find((p) => p.plugin === GCP)!.proposal_id;

describe("multisigStatus (§4 table)", () => {
	const p = multisig();
	it("executed → EXECUTED, whatever the time", () => {
		expect(multisigStatus({ ...p, executed: true }, START - 1)).toBe("EXECUTED");
		expect(multisigStatus({ ...p, executed: true }, END + 1)).toBe("EXECUTED");
	});
	it("t(F) < startDate → PENDING", () => {
		expect(multisigStatus(p, START - 1)).toBe("PENDING");
	});
	it("t(F) = endDate with approvals = minApprovals → EXECUTABLE; with fewer → ACTIVE", () => {
		expect(multisigStatus({ ...p, approvals: 3 }, END)).toBe("EXECUTABLE");
		expect(multisigStatus({ ...p, approvals: 2 }, END)).toBe("ACTIVE");
		expect(multisigStatus({ ...p, approvals: 3 }, START)).toBe("EXECUTABLE");
	});
	it("t(F) > endDate → EXPIRED, even with enough approvals", () => {
		expect(multisigStatus({ ...p, approvals: 3 }, END + 1)).toBe("EXPIRED");
	});
});

describe("tokenVotingStatus (§4 table)", () => {
	const p = tokenVoting();
	it("executed → EXECUTED; t(F) < startDate → PENDING; t(F) < endDate → ACTIVE", () => {
		expect(tokenVotingStatus({ ...p, executed: true }, false, END + 1)).toBe("EXECUTED");
		expect(tokenVotingStatus(p, true, START - 1)).toBe("PENDING");
		expect(tokenVotingStatus(p, true, END - 1)).toBe("ACTIVE");
	});
	it("t(F) = endDate: hasSucceeded true → ACCEPTED, false → REJECTED", () => {
		expect(tokenVotingStatus(p, true, END)).toBe("ACCEPTED");
		expect(tokenVotingStatus(p, false, END)).toBe("REJECTED");
	});
});

describe("settled proposals", () => {
	it("Admin is always settled; Multisig settles on EXECUTED/EXPIRED, TokenVoting on EXECUTED/REJECTED", () => {
		expect(isSettled("admin", null)).toBe(true);
		expect(["EXECUTED", "EXPIRED", "ACTIVE", "EXECUTABLE", "PENDING"].map((s) => isSettled("multisig", s))).toEqual([true, true, false, false, false]);
		expect(["EXECUTED", "REJECTED", "ACCEPTED", "ACTIVE", "PENDING"].map((s) => isSettled("tokenVoting", s))).toEqual([true, true, false, false, false]);
		expect(isSettled("multisig", null)).toBe(false);
	});

	it("never targets Admin, unknown or unsupported plugins", () => {
		const c = (over: Partial<ReadCandidate>): ReadCandidate => ({ plugin: GCP, proposal_id: "1", kind: "multisig", supported: 1, end_date: END, status: null, ...over });
		expect(readTargets([c({ plugin: ADMIN, kind: "admin" }), c({ kind: "unknown" }), c({ supported: 0 }), c({})]).map((t) => t.kind)).toEqual(["multisig"]);
	});
});

describe("Admin proposals", () => {
	it("are EXECUTED in the rebuild and no call is queued for them", async () => {
		const derived = derive(HISTORY, new Map());
		const admins = derived.proposals.filter((p) => p.plugin === ADMIN);
		expect(admins.length).toBe(4);
		expect(admins.every((p) => p.status === "EXECUTED" && p.executable === null && p.read_block === null)).toBe(true);

		await writeEvents(HISTORY);
		await rebuild(env.DB);
		const chain = mockChain({ multisig: new Map([[GCP_1, multisig()]]), tokenVoting: new Map() });
		await readProposals(chain.client, env.DB, pin(START + 10));
		expect(chain.seen.length).toBeGreaterThan(0);
		expect(chain.seen.some((call) => call.target === ADMIN)).toBe(false);
		expect((await readsTable()).some((r) => r.plugin === ADMIN)).toBe(false);
		expect((await proposalsTable()).filter((p) => p.plugin === ADMIN).every((p) => p.status === "EXECUTED")).toBe(true);
	});
});

describe("readProposals", () => {
	beforeEach(() => {
		nextLog = 0;
	});

	it("reads a proposal created in this run's rebuild, and writes status, tally and read_block to proposal_reads and proposals", async () => {
		const sbp7 = created(SBP, 7n);
		await writeEvents([...HISTORY, sbp7]);
		await rebuild(env.DB);
		const chain = mockChain({ multisig: new Map([[GCP_1, multisig({ approvals: 3 })]]), tokenVoting: new Map([["7", tokenVoting()]]) });
		const rows = await readProposals(chain.client, env.DB, pin(END));
		expect(chain.requests()).toBe(1);
		// REJECTED, so no execute simulation follows the getters.
		expect(chain.seen.filter((c) => c.target === SBP).map((c) => [c.functionName, c.id])).toEqual([
			["getProposal", "7"],
			["hasSucceeded", "7"],
		]);
		expect(rows).toHaveLength(2);
		const reads = await readsTable();
		expect(reads).toEqual([
			{ plugin: GCP, proposal_id: GCP_1, status: "EXECUTABLE", executable: null, tally: JSON.stringify({ approvals: "3", minApprovals: "3" }), read_block: 26_700_000 },
			{ plugin: SBP, proposal_id: "7", status: "REJECTED", executable: null, tally: JSON.stringify({ abstain: "1", yes: "20", no: "3" }), read_block: 26_700_000 },
		]);
		const sbp = (await proposalsTable()).find((p) => p.plugin === SBP && p.proposal_id === "7")!;
		expect(sbp).toMatchObject({ status: "REJECTED", executable: null, tally: reads[1]!.tally, read_block: 26_700_000 });

		// A later rebuild leaves proposal_reads unchanged and joins it again.
		await rebuild(env.DB);
		expect(await readsTable()).toEqual(reads);
		expect((await proposalsTable()).find((p) => p.plugin === SBP && p.proposal_id === "7")).toMatchObject({ status: "REJECTED", read_block: 26_700_000 });
	});

	it("stores an ACCEPTED proposal whose simulated execute reverts with executable false, and one that simulates cleanly with true", async () => {
		await writeEvents([...HISTORY, created(SBP, 7n), created(SBP, 8n)]);
		await rebuild(env.DB);
		const chain = mockChain({
			multisig: new Map([[GCP_1, multisig()]]),
			tokenVoting: new Map([
				["7", tokenVoting({ hasSucceeded: true, executeReverts: true })],
				["8", tokenVoting({ hasSucceeded: true, executeReverts: false })],
			]),
		});
		await readProposals(chain.client, env.DB, pin(END));
		const reads = await readsTable();
		expect(reads.find((r) => r.proposal_id === "7")).toMatchObject({ status: "ACCEPTED", executable: 0 });
		expect(reads.find((r) => r.proposal_id === "8")).toMatchObject({ status: "ACCEPTED", executable: 1 });
		expect((await proposalsTable()).find((p) => p.proposal_id === "7")).toMatchObject({ status: "ACCEPTED", executable: 0 });
	});

	it("simulates each ACCEPTED proposal's execute in its own call, so one's success does not make another revert", async () => {
		await writeEvents([...HISTORY, created(SBP, 7n), created(SBP, 8n)]);
		await rebuild(env.DB);
		// Both spend the same treasury balance: either alone can execute.
		const chain = mockChain({
			multisig: new Map([[GCP_1, multisig()]]),
			tokenVoting: new Map([
				["7", tokenVoting({ hasSucceeded: true, spendsTreasury: true })],
				["8", tokenVoting({ hasSucceeded: true, spendsTreasury: true })],
			]),
		});
		await readProposals(chain.client, env.DB, pin(END));
		const reads = await readsTable();
		expect(reads.find((r) => r.proposal_id === "7")).toMatchObject({ status: "ACCEPTED", executable: 1 });
		expect(reads.find((r) => r.proposal_id === "8")).toMatchObject({ status: "ACCEPTED", executable: 1 });
		// One batch of getters, then one call per simulation.
		expect(chain.requests()).toBe(3);
		expect(chain.seen.filter((c) => c.functionName === "execute").map((c) => c.id)).toEqual(["7", "8"]);
	});

	it("gives Multisig EXPIRED after endDate even when hasSucceeded is true", async () => {
		await writeEvents(HISTORY);
		await rebuild(env.DB);
		const chain = mockChain({ multisig: new Map([[GCP_1, multisig({ approvals: 3, hasSucceeded: true })]]), tokenVoting: new Map() });
		await readProposals(chain.client, env.DB, pin(END + 1));
		expect(chain.seen.map((c) => c.functionName)).toEqual(["getProposal", "hasSucceeded"]);
		expect((await readsTable())[0]).toMatchObject({ plugin: GCP, status: "EXPIRED", executable: null });
	});

	it("gives the §4 statuses through the batch: PENDING, ACTIVE, EXECUTED and TokenVoting ACTIVE before endDate", async () => {
		await writeEvents([...HISTORY, created(SBP, 7n)]);
		await rebuild(env.DB);
		const run = async (gcp: ReturnType<typeof multisig>, sbp: ReturnType<typeof tokenVoting>, at: number) => {
			await env.DB.prepare("DELETE FROM proposal_reads").run();
			const chain = mockChain({ multisig: new Map([[GCP_1, gcp]]), tokenVoting: new Map([["7", sbp]]) });
			await readProposals(chain.client, env.DB, pin(at));
			const reads = await readsTable();
			return { gcp: reads.find((r) => r.plugin === GCP)!.status, sbp: reads.find((r) => r.plugin === SBP)!.status, seen: chain.seen };
		};
		expect(await run(multisig(), tokenVoting(), START - 1)).toMatchObject({ gcp: "PENDING", sbp: "PENDING" });
		const active = await run(multisig({ approvals: 2 }), tokenVoting({ hasSucceeded: true }), END - 1);
		expect(active).toMatchObject({ gcp: "ACTIVE", sbp: "ACTIVE" });
		// Before the event's endDate no execute simulation is queued.
		expect(active.seen.some((c) => c.functionName === "execute")).toBe(false);
		expect(await run(multisig({ executed: true }), tokenVoting({ executed: true }), END + 5)).toMatchObject({ gcp: "EXECUTED", sbp: "EXECUTED" });
	});

	it("queues no call for a proposal stored as EXECUTED, EXPIRED or REJECTED, and makes no RPC call when nothing is open", async () => {
		const events = [...HISTORY, created(SBP, 7n), created(SBP, 8n)];
		await writeEvents(events, [
			[GCP, GCP_1, "EXPIRED", null, null, 1],
			[SBP, "7", "REJECTED", null, null, 1],
			[SBP, "8", "EXECUTED", null, null, 1],
		]);
		await rebuild(env.DB);
		const chain = mockChain({ multisig: new Map([[GCP_1, multisig()]]), tokenVoting: new Map() });
		expect(await readProposals(chain.client, env.DB, pin(END + 1))).toEqual([]);
		expect(chain.requests()).toBe(0);

		// An open one next to them is read alone.
		await env.DB.prepare("UPDATE proposal_reads SET status = 'EXECUTED' WHERE plugin = ?").bind(GCP).run();
		await env.DB.prepare("UPDATE proposal_reads SET status = 'ACCEPTED' WHERE proposal_id = '8'").bind().run();
		const again = mockChain({ multisig: new Map(), tokenVoting: new Map([["8", tokenVoting({ executed: true })]]) });
		await readProposals(again.client, env.DB, pin(END + 1));
		expect(new Set(again.seen.map((c) => `${c.target}:${c.id}`))).toEqual(new Set([`${SBP}:8`]));
	});

	it("never calls canExecute", async () => {
		await writeEvents([...HISTORY, created(SBP, 7n)]);
		await rebuild(env.DB);
		const chain = mockChain({ multisig: new Map([[GCP_1, multisig({ approvals: 3 })]]), tokenVoting: new Map([["7", tokenVoting({ hasSucceeded: true })]]) });
		await readProposals(chain.client, env.DB, pin(END));
		// The vendored ABIs leave canExecute out, so check its selector directly.
		const canExecute = toFunctionSelector("function canExecute(uint256 _proposalId)");
		expect(chain.seen.map((c) => c.functionName).sort()).toEqual(["execute", "getProposal", "getProposal", "hasSucceeded", "hasSucceeded"]);
		expect(chain.seen.some((c) => c.selector === canExecute)).toBe(false);
		// The planned list, independently of the mock: only the three functions.
		const plan = planReads([
			{ plugin: GCP, proposal_id: "1", kind: "multisig", end_date: END },
			{ plugin: SBP, proposal_id: "2", kind: "tokenVoting", end_date: END },
		]);
		expect(plan.calls.map((c) => c.functionName)).toEqual(["getProposal", "hasSucceeded", "getProposal", "hasSucceeded"]);
		expect(executeCall({ plugin: SBP, proposal_id: "2" }).functionName).toBe("execute");
		expect([...plan.calls, executeCall({ plugin: SBP, proposal_id: "2" })].some((c) => c.functionName === "canExecute")).toBe(false);
	});
});
