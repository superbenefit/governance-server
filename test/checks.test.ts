import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { daoAbi, governanceErc20Abi, multisigAbi, tokenVotingAbi } from "../abi";
import { rebuild } from "../src/sync/apply";
import { type CheckTarget, checksDue, loadCheckTargets, pendingChecks, planChecks, readAtPin } from "../src/sync/checks";
import { DAO_ADDRESS, EXECUTE_PROPOSAL_PERMISSION_ID } from "../src/sync/dao";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { MULTICALL3_ADDRESS, multicall3Abi } from "../src/sync/multicall";
import { parseRpcUrls } from "../src/sync/providers";
import { type Pin, RpcClient } from "../src/sync/rpc";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2" as const;
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020" as const;
const CELL = "0xebfe24114b17c662181447ae7176063c09148bf7" as const;
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8" as const;
const TOKEN = "0x55f4a38deb10823ebcd01433df4ed037733c2268" as const;
const NEW_SIGNER = "0x00000000000000000000000000000000000000b2" as const;

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const timeOf = (block: number) => BLOCKS[String(block)]?.timestamp ?? 1_800_000_000 + block;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: timeOf(Number(log.blockNumber)) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

const F = LAST + 1_000;
const PIN: Pin = { number: F, hash: pad("0xf"), timestamp: 1_900_000_000 };

/** A synthetic MembersAdded on GCP, encoded with viem from the vendored ABI and decoded like a real log. */
function membersAdded(members: Hex[], block = LAST + 10): TimedEvent {
	const abiEvent = (multisigAbi as readonly unknown[] as AbiEvent[]).find((item) => item.type === "event" && item.name === "MembersAdded") as AbiEvent;
	const args: Record<string, unknown> = { members };
	const topics = encodeEventTopics({ abi: [abiEvent], eventName: "MembersAdded", args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const raw: RawLog = {
		address: GCP,
		topics,
		data: encodeAbiParameters(body, body.map((input) => args[input.name as string])),
		blockNumber: hex(block),
		blockHash: pad(hex(block)),
		transactionHash: pad(hex(block * 10_000)),
		logIndex: hex(0),
	};
	return decodeTimed([timed(raw)])[0] as TimedEvent;
}

async function writeEvents(events: readonly TimedEvent[]) {
	await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM proposal_reads")]);
	await env.DB.batch(
		events.map((e) =>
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
	);
}

/** Settles every stored proposal, so the batch at F carries only checks. */
async function settleProposals() {
	await env.DB.prepare(
		"INSERT INTO proposal_reads (plugin, proposal_id, status, executable, tally, read_block) SELECT plugin, proposal_id, 'EXECUTED', NULL, NULL, 1 FROM proposals",
	).run();
}

const setCursor = (block: number | null) => env.DB.prepare("UPDATE sync_state SET cursor_block = ?").bind(block).run();
const syncState = async () => (await env.DB.prepare("SELECT cursor_block, last_error, checks_pending FROM sync_state").first())!;

// --- A mock chain whose truth is the derived rows, with overrides. ---

interface Truth {
	listed: Map<Hex, Set<Hex>>;
	length: Map<Hex, bigint>;
	votes: Map<Hex, bigint>;
	supply: bigint;
	admins: Set<Hex>;
}

/** The chain state that agrees with the stored members. */
async function truthFromMembers(): Promise<Truth> {
	const { results } = await env.DB.prepare("SELECT plugin, address, role, weight, balance FROM members").all<{
		plugin: Hex;
		address: Hex;
		role: string;
		weight: string | null;
		balance: string | null;
	}>();
	const truth: Truth = { listed: new Map(), length: new Map(), votes: new Map(), supply: 0n, admins: new Set() };
	for (const m of results) {
		if (m.role === "signer") {
			const set = truth.listed.get(m.plugin) ?? new Set();
			set.add(m.address);
			truth.listed.set(m.plugin, set);
			truth.length.set(m.plugin, BigInt(set.size));
		} else if (m.role === "holder") {
			truth.votes.set(m.address, BigInt(m.weight ?? "0"));
			truth.supply += BigInt(m.balance ?? "0");
		} else if (m.plugin === ADMIN) truth.admins.add(m.address);
	}
	return truth;
}

type Sub = { target: Hex; allowFailure: boolean; callData: Hex };
interface Seen {
	target: Hex;
	functionName: string;
	args: readonly unknown[];
}

const providers = parseRpcUrls(env.RPC_URLS);
const CHECK_FUNCTIONS = ["isListed", "addresslistLength", "getVotes", "totalSupply", "hasPermission"];

function mockChain(truth: Truth) {
	const seen: Seen[] = [];
	let requests = 0;
	const answer = (sub: Sub) => {
		const target = sub.target.toLowerCase() as Hex;
		const abi = target === DAO_ADDRESS ? daoAbi : target === TOKEN ? governanceErc20Abi : target === SBP ? tokenVotingAbi : multisigAbi;
		const { functionName, args = [] } = decodeFunctionData({ abi, data: sub.callData }) as { functionName: string; args?: readonly unknown[] };
		seen.push({ target, functionName, args });
		const ok = (result: unknown) => ({ success: true, returnData: encodeFunctionResult({ abi, functionName, result } as never) });
		const who = String(args[0] ?? "").toLowerCase() as Hex;
		switch (functionName) {
			case "isListed":
				return ok(truth.listed.get(target)?.has(who) ?? false);
			case "addresslistLength":
				return ok(truth.length.get(target) ?? 0n);
			case "getVotes":
				return ok(truth.votes.get(who) ?? 0n);
			case "totalSupply":
				return ok(truth.supply);
			case "hasPermission": {
				const [where, member, permission, data] = args as [Hex, Hex, Hex, Hex];
				const granted = where.toLowerCase() === ADMIN && permission === EXECUTE_PROPOSAL_PERMISSION_ID && data === "0x" && truth.admins.has(member.toLowerCase() as Hex);
				return ok(granted);
			}
			default:
				// Proposal getters: reverting keeps the proposal's previous read.
				return { success: false, returnData: "0x" as Hex };
		}
	};
	const fetch = async (_url: string, init?: RequestInit) => {
		requests++;
		const request = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }, Hex] };
		expect(request.params[0].to).toBe(MULTICALL3_ADDRESS);
		expect(request.params[1]).toBe(hex(F));
		const { args } = decodeFunctionData({ abi: multicall3Abi, data: request.params[0].data });
		const result = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: (args[0] as readonly Sub[]).map(answer) });
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	};
	return {
		client: new RpcClient(providers, { fetch }),
		seen,
		checks: () => seen.filter((s) => CHECK_FUNCTIONS.includes(s.functionName)),
		requests: () => requests,
	};
}

beforeEach(async () => {
	await env.DB.prepare("UPDATE sync_state SET cursor_block = NULL, last_error = NULL, checks_pending = 0").run();
	await writeEvents(HISTORY);
});

/** The real history rebuilt with the cursor at F and checks pending. */
async function rebuiltAtF() {
	await rebuild(env.DB);
	await settleProposals();
	await setCursor(F);
}

describe("checks_pending", () => {
	it("a rebuild sets checks_pending", async () => {
		expect((await syncState()).checks_pending).toBe(0);
		await rebuild(env.DB);
		expect((await syncState()).checks_pending).toBe(1);
	});

	it("with checks_pending clear, a run queues none of the checks", async () => {
		await rebuild(env.DB);
		await env.DB.prepare("UPDATE sync_state SET checks_pending = 0").run();
		await setCursor(F);
		expect(await pendingChecks(env.DB, PIN)).toBeNull();

		// An open proposal still makes a batch, which carries no check.
		const chain = mockChain(await truthFromMembers());
		const result = await readAtPin(chain.client, env.DB, PIN);
		expect(chain.requests()).toBe(1);
		expect(chain.seen.length).toBeGreaterThan(0);
		expect(chain.checks()).toEqual([]);
		expect(result.checks).toBeNull();
		expect(await syncState()).toMatchObject({ checks_pending: 0, last_error: null });
	});

	it("with nothing open and checks_pending clear, a run makes no RPC call", async () => {
		await rebuild(env.DB);
		await settleProposals();
		await env.DB.prepare("UPDATE sync_state SET checks_pending = 0").run();
		await setCursor(F);
		const chain = mockChain(await truthFromMembers());
		await readAtPin(chain.client, env.DB, PIN);
		expect(chain.requests()).toBe(0);
	});

	it("a run whose cursor is short of F queues no checks and leaves checks_pending set", async () => {
		await rebuild(env.DB);
		await settleProposals();
		await setCursor(F - 1);
		expect(checksDue({ cursor_block: F - 1, checks_pending: 1 }, PIN)).toBe(false);
		expect(checksDue({ cursor_block: null, checks_pending: 1 }, PIN)).toBe(false);
		expect(await pendingChecks(env.DB, PIN)).toBeNull();
		const chain = mockChain(await truthFromMembers());
		const result = await readAtPin(chain.client, env.DB, PIN);
		expect(chain.requests()).toBe(0);
		expect(result.checks).toBeNull();
		expect((await syncState()).checks_pending).toBe(1);
	});

	it("a run that stores no events but brings the cursor to F runs the pending checks (backfill)", async () => {
		// The backfill's last chunk rebuilt short of F.
		await rebuild(env.DB);
		await settleProposals();
		await setCursor(F - 4_000);
		// The next run stores no events and only moves the cursor to F; it does not rebuild.
		await setCursor(F);
		const chain = mockChain(await truthFromMembers());
		const result = await readAtPin(chain.client, env.DB, PIN);
		expect(chain.requests()).toBe(1);
		expect(chain.checks().length).toBeGreaterThan(0);
		expect(result.checks).toEqual({ failures: [], error: null });
		expect(await syncState()).toMatchObject({ checks_pending: 0, last_error: null });
	});
});

describe("the check calls", () => {
	it("cover every derived signer, holder and admin, with one length per multisig and one supply", async () => {
		await rebuiltAtF();
		const { results: members } = await env.DB.prepare("SELECT plugin, address, role FROM members").all<{ plugin: Hex; address: Hex; role: string }>();
		const chain = mockChain(await truthFromMembers());
		await readAtPin(chain.client, env.DB, PIN);
		const calls = chain.checks();
		const signers = members.filter((m) => m.role === "signer");
		const holders = members.filter((m) => m.role === "holder");
		const admins = members.filter((m) => m.role === "admin");
		expect(signers.filter((m) => m.plugin === GCP)).toHaveLength(6);
		expect(signers.filter((m) => m.plugin === CELL)).toHaveLength(2);
		expect(holders.length).toBeGreaterThan(0);
		expect(admins.length).toBeGreaterThan(0);

		const listed = calls.filter((c) => c.functionName === "isListed").map((c) => `${c.target}:${String(c.args[0]).toLowerCase()}`);
		expect(listed.sort()).toEqual(signers.map((m) => `${m.plugin}:${m.address}`).sort());
		expect(calls.filter((c) => c.functionName === "addresslistLength").map((c) => c.target).sort()).toEqual([CELL, GCP].sort());
		const votes = calls.filter((c) => c.functionName === "getVotes");
		expect(votes.every((c) => c.target === TOKEN)).toBe(true);
		expect(votes.map((c) => String(c.args[0]).toLowerCase()).sort()).toEqual(holders.map((m) => m.address).sort());
		expect(calls.filter((c) => c.functionName === "totalSupply").map((c) => c.target)).toEqual([TOKEN]);
		const permissions = calls.filter((c) => c.functionName === "hasPermission");
		expect(permissions.every((c) => c.target === DAO_ADDRESS)).toBe(true);
		expect(permissions.map((c) => c.args.map((a) => String(a).toLowerCase()))).toEqual(admins.map((m) => [ADMIN, m.address, EXECUTE_PROPOSAL_PERMISSION_ID, "0x"]));
	});

	it("share the run's one Multicall3 batch with the proposal getters", async () => {
		await rebuild(env.DB);
		await setCursor(F);
		const chain = mockChain(await truthFromMembers());
		await readAtPin(chain.client, env.DB, PIN);
		expect(chain.requests()).toBe(1);
		expect(chain.seen.some((s) => s.functionName === "getProposal")).toBe(true);
		expect(chain.checks().length).toBeGreaterThan(0);
	});

	it("are built from the current derived rows, including those the same run's rebuild produced", async () => {
		await rebuild(env.DB);
		await setCursor(F);
		expect((await loadCheckTargets(env.DB)).find((t) => t.plugin === GCP)?.members.map((m) => m.address)).not.toContain(NEW_SIGNER);

		// This run stores a MembersAdded and rebuilds; the checks see the new signer.
		await writeEvents([...HISTORY, membersAdded([NEW_SIGNER])]);
		await rebuild(env.DB);
		await settleProposals();
		const plan = (await pendingChecks(env.DB, PIN))!;
		const gcp = plan.checks.filter((c) => c.plugin === GCP);
		expect(gcp.filter((c) => c.functionName === "isListed").map((c) => c.account)).toContain(NEW_SIGNER);
		expect(gcp.find((c) => c.functionName === "addresslistLength")?.expected).toBe(7n);
	});

	it("compare totalSupply() with the sum of the derived balances", () => {
		const target: CheckTarget = {
			plugin: SBP,
			kind: "tokenVoting",
			token: TOKEN,
			members: [
				{ address: "0x00000000000000000000000000000000000000c1", weight: "5", balance: "7" },
				{ address: "0x00000000000000000000000000000000000000c2", weight: "9", balance: "0" },
				{ address: "0x00000000000000000000000000000000000000c3", weight: "0", balance: "3" },
			],
		};
		const plan = planChecks([target]);
		expect(plan.calls).toHaveLength(4);
		expect(plan.checks.map((c) => [c.functionName, c.expected])).toEqual([
			["getVotes", 5n],
			["getVotes", 9n],
			["getVotes", 0n],
			["totalSupply", 10n],
		]);
	});
});

describe("mismatches", () => {
	async function runWith(change: (truth: Truth) => void) {
		await rebuiltAtF();
		const truth = await truthFromMembers();
		change(truth);
		const chain = mockChain(truth);
		const result = await readAtPin(chain.client, env.DB, PIN);
		return { result, state: await syncState() };
	}

	it("6 derived signers with addresslistLength() returning 5 sets last_error", async () => {
		const { result, state } = await runWith((t) => t.length.set(GCP, 5n));
		expect(result.checks?.failures).toEqual([`addresslistLength() on ${GCP} returned 5, derived 6`]);
		expect(state.last_error).toBe(`checks failed: addresslistLength() on ${GCP} returned 5, derived 6`);
		expect(state.checks_pending).toBe(1);
	});

	it("isListed(m) returning false for a derived signer sets last_error", async () => {
		let dropped = "";
		const { state } = await runWith((t) => {
			const set = t.listed.get(CELL)!;
			dropped = [...set][0]!;
			set.delete(dropped as Hex);
		});
		expect(state.last_error).toBe(`checks failed: isListed(${dropped}) on ${CELL} returned false, derived true`);
		expect(state.checks_pending).toBe(1);
	});

	it("getVotes(h) differing from the derived weight sets last_error", async () => {
		let holder = "";
		let weight = 0n;
		const { state } = await runWith((t) => {
			[holder, weight] = [...t.votes.entries()][0]!;
			t.votes.set(holder as Hex, weight + 1n);
		});
		expect(state.last_error).toBe(`checks failed: getVotes(${holder}) on ${TOKEN} returned ${weight + 1n}, derived ${weight}`);
		expect(state.checks_pending).toBe(1);
	});

	it("hasPermission returning false for a derived admin sets last_error", async () => {
		let admin = "";
		const { state } = await runWith((t) => {
			admin = [...t.admins][0]!;
			t.admins.delete(admin as Hex);
		});
		expect(state.last_error).toBe(`checks failed: hasPermission(${admin}) on ${DAO_ADDRESS} returned false, derived true`);
		expect(state.checks_pending).toBe(1);
	});

	it("a totalSupply() that disagrees with the sum of derived balances sets last_error", async () => {
		let supply = 0n;
		const { state } = await runWith((t) => {
			supply = t.supply;
			t.supply += 1n;
		});
		expect(state.last_error).toBe(`checks failed: totalSupply() on ${TOKEN} returned ${supply + 1n}, derived ${supply}`);
		expect(state.checks_pending).toBe(1);
	});

	it("names every failed check", async () => {
		const { result } = await runWith((t) => {
			t.length.set(GCP, 5n);
			t.supply += 1n;
		});
		expect(result.checks?.failures).toHaveLength(2);
		expect(result.checks?.error).toContain("; ");
	});

	it("when all checks pass after a failed run, last_error and checks_pending are cleared", async () => {
		const failed = await runWith((t) => t.length.set(GCP, 5n));
		expect(failed.state.checks_pending).toBe(1);
		expect(failed.state.last_error).not.toBeNull();

		// The next run: no rebuild, the chain now agrees.
		const chain = mockChain(await truthFromMembers());
		const result = await readAtPin(chain.client, env.DB, PIN);
		expect(chain.checks().length).toBeGreaterThan(0);
		expect(result.checks).toEqual({ failures: [], error: null });
		expect(await syncState()).toMatchObject({ checks_pending: 0, last_error: null });

		// And a later run with checks_pending clear queues none.
		const idle = mockChain(await truthFromMembers());
		await readAtPin(idle.client, env.DB, PIN);
		expect(idle.requests()).toBe(0);
	});
});
