import { env } from "cloudflare:workers";
import { type Abi, type Hex, decodeFunctionData, encodeFunctionResult } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { daoAbi, governanceErc20Abi, multisigAbi } from "../abi";
import { REBUILD_VERSION } from "../src/sync/apply";
import { DAO_CREATION_BLOCK } from "../src/sync/dao";
import { MULTICALL3_ADDRESS, multicall3Abi } from "../src/sync/multicall";
import { sanitizeDescription } from "../src/sync/sanitize";
import { LEASE_SECONDS, type SyncOptions, type SyncSummary, sync } from "../src/sync/sync";
import blocksFixture from "./fixtures/ipfs/blocks.json";
import history from "./fixtures/aragon/history.json";

// A mock chain serving the real sb.dao.eth history (test/fixtures/aragon/history.json)
// to every provider in the production RPC_URLS, and the real IPFS blocks from
// test/fixtures/ipfs/blocks.json on the first gateway.

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
type Filter = { fromBlock: string; toBlock: string; address: string[]; topics: (string[] | string | null)[] };
type Call = { host: string; method: string; params: unknown[] };

const POOL = history.logs as RawLog[];
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const IPFS: Record<string, string> = blocksFixture.blocks;
const LAST = history.toBlock;
const NOW = 1_800_000_000;
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const GCP_1_CID = "QmfT22eQJHTukxjrsK4cKmwhXiMsy1ijXKcbG1oLBpd8g3";

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const hashOf = (block: number) => (BLOCKS[String(block)]?.hash ?? pad(hex(block))) as Hex;

function matches(log: RawLog, filter: Filter): boolean {
	const block = Number(log.blockNumber);
	if (block < Number(filter.fromBlock) || block > Number(filter.toBlock)) return false;
	if (!filter.address.map((a) => a.toLowerCase()).includes(log.address.toLowerCase())) return false;
	return filter.topics.every((wanted, i) => {
		if (wanted === null) return true;
		const topic = log.topics[i]?.toLowerCase();
		return (Array.isArray(wanted) ? wanted : [wanted]).some((w) => w.toLowerCase() === topic);
	});
}

interface Chain {
	/** The finalized block. */
	F: number;
	/** Serve IPFS blocks from the first gateway. */
	ipfs: boolean;
	/** Per host: replaces the eth_getLogs answer (an error response, or altered logs). */
	logs?: Record<string, (filter: Filter, logs: RawLog[]) => Response | RawLog[] | undefined>;
}

type SubCall = { target: Hex; allowFailure: boolean; callData: Hex };
const CHECK_ABIS: Abi[] = [multisigAbi as Abi, governanceErc20Abi as Abi, daoAbi as Abi];

/** Answers one Multicall3 sub-call: checks from the stored members (so they pass), proposal getters revert. */
async function answer(sub: SubCall) {
	for (const abi of CHECK_ABIS) {
		let decoded: { functionName: string; args?: readonly unknown[] };
		try {
			decoded = decodeFunctionData({ abi, data: sub.callData }) as typeof decoded;
		} catch {
			continue;
		}
		const { functionName, args = [] } = decoded;
		const target = sub.target.toLowerCase();
		const who = String(args[0] ?? "").toLowerCase();
		const ok = (result: unknown) => ({ success: true, returnData: encodeFunctionResult({ abi, functionName, result } as never) });
		const members = (await env.DB.prepare("SELECT plugin, address, role, weight, balance FROM members").all<Record<string, string>>()).results;
		switch (functionName) {
			case "isListed":
				return ok(members.some((m) => m.plugin === target && m.address === who && m.role === "signer"));
			case "addresslistLength":
				return ok(BigInt(members.filter((m) => m.plugin === target && m.role === "signer").length));
			case "getVotes":
				return ok(BigInt(members.find((m) => m.address === who && m.role === "holder")?.weight ?? "0"));
			case "totalSupply":
				return ok(members.filter((m) => m.role === "holder").reduce((sum, m) => sum + BigInt(m.balance ?? "0"), 0n));
			case "hasPermission": {
				const [where, member] = (args as string[]).map((a) => a.toLowerCase());
				return ok(members.some((m) => m.plugin === where && m.address === member && m.role === "admin"));
			}
		}
	}
	return { success: false, returnData: "0x" as Hex };
}

function mockChain(chain: Chain) {
	const calls: Call[] = [];
	const ipfs: string[] = [];
	const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
		const parsed = new URL(url);
		if (parsed.pathname.startsWith("/ipfs/")) {
			const cid = parsed.pathname.slice("/ipfs/".length);
			ipfs.push(cid);
			const block = IPFS[cid];
			if (!chain.ipfs || parsed.hostname !== "ipfs.filebase.io" || !block) return new Response("not found", { status: 404 });
			return new Response(Uint8Array.from(atob(block), (c) => c.charCodeAt(0)));
		}
		const host = parsed.hostname;
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
		calls.push({ host, method, params });
		const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "eth_getBlockByNumber") {
			const tag = params[0] as string;
			const number = tag === "finalized" ? chain.F : Number(tag);
			if (number > chain.F) return ok(null);
			return ok({ number: hex(number), hash: hashOf(number), timestamp: hex(BLOCKS[String(number)]?.timestamp ?? NOW - 3_600) });
		}
		if (method === "eth_getLogs") {
			const filter = params[0] as Filter;
			const logs = POOL.filter((log) => matches(log, filter));
			const override = chain.logs?.[host]?.(filter, logs);
			if (override instanceof Response) return override;
			return ok(override ?? logs);
		}
		if (method === "eth_call") {
			const [{ to, data }] = params as [{ to: Hex; data: Hex }];
			if (to.toLowerCase() !== MULTICALL3_ADDRESS) {
				// ENS lookups: no primary name.
				return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } });
			}
			const { args } = decodeFunctionData({ abi: multicall3Abi, data });
			const results = await Promise.all((args[0] as readonly SubCall[]).map(answer));
			return ok(encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results }));
		}
		throw new Error(`unexpected ${method}`);
	};
	return { fetch, calls, ipfs };
}

const lines: string[] = [];
async function run(chain: Chain, options: SyncOptions = {}) {
	const mock = mockChain(chain);
	const before = lines.length;
	const summary = await sync(env, { fetch: mock.fetch, now: () => NOW, log: (line) => lines.push(line), ...options });
	expect(lines.length - before).toBe(1);
	expect(JSON.parse(lines.at(-1) as string)).toEqual(summary);
	return { summary, ...mock };
}

const TABLES = ["events", "dao", "plugins", "members", "permissions", "proposals", "activities", "proposal_reads", "metadata", "names"];

async function reset() {
	await env.DB.batch([
		...TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
		env.DB.prepare(
			"UPDATE sync_state SET cursor_block = NULL, cursor_hash = NULL, synced_at = NULL, last_error = NULL, lease_until = NULL, rebuild_version = 0, checks_pending = 0",
		),
	]);
}

type State = { cursor_block: number | null; cursor_hash: string | null; synced_at: number | null; last_error: string | null; lease_until: number | null; rebuild_version: number; checks_pending: number };
const state = async () => (await env.DB.prepare("SELECT * FROM sync_state").first<State>())!;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const eventKeys = async () =>
	(await env.DB.prepare("SELECT block, log_index FROM events ORDER BY block, log_index").all<{ block: number; log_index: number }>()).results.map(
		(r) => `${r.block}:${r.log_index}`,
	);
/** Every row of every table, to tell whether a run wrote anything. */
async function snapshot() {
	const out: Record<string, unknown[]> = {};
	for (const table of [...TABLES, "sync_state"]) out[table] = (await env.DB.prepare(`SELECT * FROM ${table}`).all()).results;
	return out;
}

const getLogs = (calls: Call[]) => calls.filter((c) => c.method === "eth_getLogs");
const stateReads = (calls: Call[]) => calls.filter((c) => c.method === "eth_call" && (c.params[0] as { to: string }).to.toLowerCase() === MULTICALL3_ADDRESS);

/** The full history synced to F, with every proposal settled and checks passed. */
async function synced(F = LAST + 100, ipfs = true): Promise<SyncSummary> {
	const { summary } = await run({ F, ipfs });
	expect(summary.outcome).toBe("synced");
	await env.DB.prepare(
		"INSERT OR REPLACE INTO proposal_reads (plugin, proposal_id, status, executable, tally, read_block) SELECT plugin, proposal_id, 'EXECUTED', NULL, NULL, 1 FROM proposals",
	).run();
	// Every member's name looked up, so later runs have none due.
	await env.DB.prepare("INSERT OR REPLACE INTO names (address, ens, resolved_at) SELECT DISTINCT address, NULL, ? FROM members").bind(NOW).run();
	return summary;
}

beforeEach(reset);

describe("full run", () => {
	it("backfills the real history from the DAO creation block in one run", async () => {
		const F = LAST + 100;
		const { summary, calls } = await run({ F, ipfs: true });
		expect(summary).toMatchObject({ outcome: "synced", pin: F, cursor_before: null, cursor: F, behind: 0, events: POOL.length, rebuilt: true, error: null });
		expect(summary.checks).toBe("passed");
		expect(getLogs(calls)[0]?.params[0]).toMatchObject({ fromBlock: hex(DAO_CREATION_BLOCK) });
		expect(await count("events")).toBe(POOL.length);
		expect(await state()).toMatchObject({
			cursor_block: F,
			cursor_hash: hashOf(F),
			synced_at: NOW,
			last_error: null,
			lease_until: null,
			rebuild_version: REBUILD_VERSION,
			checks_pending: 0,
		});
		expect(await count("plugins")).toBe(4);
		expect(await count("proposals")).toBeGreaterThan(0);
		expect(await count("members")).toBeGreaterThan(0);
	});
});

describe("lease", () => {
	it("a run that finds lease_until in the future makes no RPC calls and writes nothing", async () => {
		await env.DB.prepare("UPDATE sync_state SET lease_until = ?").bind(NOW + 60).run();
		const before = await snapshot();
		const { summary, calls, ipfs } = await run({ F: LAST + 100, ipfs: true });
		expect(summary.outcome).toBe("leased");
		expect(calls).toEqual([]);
		expect(ipfs).toEqual([]);
		expect(summary.requests).toBe(0);
		expect(await snapshot()).toEqual(before);
	});

	it("takes an expired lease for 10 minutes and releases it", async () => {
		await env.DB.prepare("UPDATE sync_state SET lease_until = ?").bind(NOW).run();
		const seen: (number | null)[] = [];
		const mock = mockChain({ F: LAST + 100, ipfs: false });
		const fetch = async (url: string, init?: RequestInit) => {
			seen.push((await state()).lease_until);
			return mock.fetch(url, init);
		};
		await sync(env, { fetch, now: () => NOW, log: () => {} });
		expect(LEASE_SECONDS).toBe(600);
		expect(seen[0]).toBe(NOW + 600);
		expect((await state()).lease_until).toBeNull();
	});
});

describe("early exit", () => {
	it("a run where F equals the stored cursor exits after the pin", async () => {
		const F = LAST + 100;
		await synced(F);
		const before = await state();
		const { summary, calls, ipfs } = await run({ F, ipfs: true });
		expect(summary.outcome).toBe("unchanged");
		expect(calls.map((c) => [c.method, c.params[0]])).toEqual([["eth_getBlockByNumber", "finalized"]]);
		expect(ipfs).toEqual([]);
		// Only the lease was taken and released; synced_at stays, so the data ages.
		expect(await state()).toEqual(before);
	});
});

describe("idle run", () => {
	it("makes the pin and one empty log range from each of two providers, and writes only the sync_state row", async () => {
		await synced(LAST + 100);
		const before = await snapshot();
		const prepared: string[] = [];
		const db = new Proxy(env.DB, {
			get(target, key) {
				if (key === "prepare") {
					return (sql: string) => {
						prepared.push(sql.replace(/\s+/g, " ").trim());
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const F = LAST + 200;
		const mock = mockChain({ F, ipfs: true });
		const summary = await sync({ ...env, DB: db }, { fetch: mock.fetch, now: () => NOW + 900, log: () => {} });
		expect(summary).toMatchObject({ outcome: "synced", chunks: 1, events: 0, rebuilt: false, reads: 0, checks: null, names_resolved: 0, error: null });

		// RPC: the pin, then eth_getLogs only, on two providers, each over the one range LAST+101..F.
		expect(mock.calls[0]).toMatchObject({ method: "eth_getBlockByNumber", params: ["finalized", false] });
		const logs = getLogs(mock.calls);
		expect(mock.calls.slice(1)).toEqual(logs);
		expect(new Set(logs.map((c) => c.host)).size).toBe(2);
		for (const call of logs) expect(call.params[0]).toMatchObject({ fromBlock: hex(LAST + 101), toBlock: hex(F) });
		// Each provider's range is one request per log filter (watch list, and the two
		// PluginSetupProcessor dao positions): see the report on §4's three-call figure.
		const perProvider = logs.length / 2;
		expect(perProvider).toBe(3);
		expect(mock.calls).toHaveLength(1 + 2 * perProvider);
		// IPFS: only the CIDs still pending (not in the fixture) are retried (§8 "IPFS down").
		expect(mock.ipfs.length).toBeGreaterThan(0);
		for (const cid of mock.ipfs) expect(IPFS[cid]).toBeUndefined();

		// D1: no table but sync_state changes, and the one row is written by the lease and the record.
		const writes = prepared.filter((sql) => /^(INSERT|UPDATE|DELETE)/i.test(sql));
		expect(writes.every((sql) => sql.startsWith("UPDATE sync_state"))).toBe(true);
		expect(writes).toHaveLength(2);
		const after = await snapshot();
		for (const table of TABLES) expect(after[table]).toEqual(before[table]);
		expect(await state()).toMatchObject({ cursor_block: F, cursor_hash: hashOf(F), synced_at: NOW + 900, lease_until: null, last_error: null });
	});
});

describe("backfill", () => {
	it("a run that stops with the cursor short of F makes no state-read call", async () => {
		const F = LAST + 100;
		const { summary, calls } = await run({ F, ipfs: true }, { maxChunks: 2 });
		expect(summary).toMatchObject({ outcome: "partial", chunks: 2, cursor: DAO_CREATION_BLOCK + 9_999, rebuilt: true, reads: null, checks: null });
		expect(stateReads(calls)).toEqual([]);
		// The rebuild left checks pending for when the cursor reaches F.
		expect(await state()).toMatchObject({ cursor_block: DAO_CREATION_BLOCK + 9_999, checks_pending: 1, last_error: null, rebuild_version: REBUILD_VERSION });

		const next = await run({ F, ipfs: true });
		expect(next.summary).toMatchObject({ outcome: "synced", cursor_before: DAO_CREATION_BLOCK + 9_999, checks: "passed" });
		expect(getLogs(next.calls)[0]?.params[0]).toMatchObject({ fromBlock: hex(DAO_CREATION_BLOCK + 10_000) });
		expect(stateReads(next.calls).length).toBeGreaterThan(0);
	});

	it("a failure after chunk 2 of 4 keeps chunks 1–2; the next run resumes at cursor + 1 with no duplicate events", async () => {
		const F = DAO_CREATION_BLOCK + 19_999;
		// The events a clean run stores over the same range.
		await run({ F, ipfs: false });
		const expected = await eventKeys();
		expect(expected.length).toBeGreaterThan(0);
		await reset();

		const third = hex(DAO_CREATION_BLOCK + 10_000);
		const down = (filter: Filter) => (filter.fromBlock === third ? new Response("down", { status: 500 }) : undefined);
		const failing = Object.fromEntries(["eth.api.pocket.network", "rpc.mevblocker.io", "ethereum.public.blockpi.network"].map((h) => [h, down]));
		const first = await run({ F, ipfs: false, logs: failing });
		expect(first.summary).toMatchObject({ outcome: "failed", chunks: 2, cursor: DAO_CREATION_BLOCK + 9_999 });
		expect(first.summary.error).toMatch(/^logs: /);
		const stored = await eventKeys();
		expect(stored).toEqual(expected.filter((key) => Number(key.split(":")[0]) <= DAO_CREATION_BLOCK + 9_999));
		expect(stored.length).toBeGreaterThan(0);
		expect(await state()).toMatchObject({ cursor_block: DAO_CREATION_BLOCK + 9_999, last_error: first.summary.error, lease_until: null, synced_at: null });
		expect(stateReads(first.calls)).toEqual([]);

		const second = await run({ F, ipfs: false });
		expect(second.summary).toMatchObject({ outcome: "synced", cursor_before: DAO_CREATION_BLOCK + 9_999, cursor: F });
		expect(getLogs(second.calls)[0]?.params[0]).toMatchObject({ fromBlock: third });
		expect(await eventKeys()).toEqual(expected);
		expect((await state()).last_error).toBeNull();
	});

	it("a log hash mismatch leaves cursor and events unchanged and sets last_error", async () => {
		const F = LAST + 100;
		await synced(F);
		const before = await snapshot();
		const extra: RawLog = { ...(POOL[0] as RawLog), blockNumber: hex(F + 50), logIndex: hex(0), blockHash: pad(hex(F + 50)) };
		const flip = (filter: Filter, logs: RawLog[]) => (Number(filter.toBlock) >= F + 50 && Number(filter.fromBlock) <= F + 50 && filter.address.includes(extra.address) ? [...logs, extra] : logs);
		const { summary } = await run({ F: F + 100, ipfs: true, logs: { "ethereum-rpc.publicnode.com": flip } });
		expect(summary.outcome).toBe("failed");
		expect(summary.error).toMatch(/^logs: .*returned 0x[0-9a-f]{64}.*returned 0x[0-9a-f]{64}/);
		const after = await snapshot();
		for (const table of TABLES) expect(after[table]).toEqual(before[table]);
		const s = await state();
		expect(s).toMatchObject({ cursor_block: F, cursor_hash: hashOf(F), last_error: summary.error, lease_until: null });
		expect(s.synced_at).toBe((before.sync_state?.[0] as State).synced_at);
	});
});

describe("rebuild triggers", () => {
	it("a run with no new logs that stores newly verified metadata rebuilds, giving the proposal its title and sanitized description", async () => {
		await synced(LAST + 100, false);
		const pending = await env.DB.prepare("SELECT title, description FROM proposals WHERE metadata_cid = ?").bind(GCP_1_CID).first();
		expect(pending).toEqual({ title: null, description: null });

		const { summary } = await run({ F: LAST + 200, ipfs: true });
		expect(summary).toMatchObject({ outcome: "synced", events: 0, rebuilt: true });
		expect(summary.metadata_stored).toBeGreaterThan(0);
		const raw = JSON.parse((await env.DB.prepare("SELECT json FROM metadata WHERE cid = ?").bind(GCP_1_CID).first<{ json: string }>())!.json) as {
			title: string;
			description: string;
		};
		const row = await env.DB.prepare("SELECT title, description FROM proposals WHERE metadata_cid = ?").bind(GCP_1_CID).first();
		expect(row).toEqual({ title: raw.title.trim(), description: sanitizeDescription(raw.description.trim()) });
		expect(raw.description).toMatch(/</);
	});

	it("raising the code's rebuild_version makes the next run rebuild with no new events and store the new version", async () => {
		await synced(LAST + 100);
		const same = await run({ F: LAST + 200, ipfs: true });
		expect(same.summary).toMatchObject({ events: 0, rebuilt: false });

		const raised = await run({ F: LAST + 300, ipfs: true }, { rebuildVersion: REBUILD_VERSION + 1 });
		expect(raised.summary).toMatchObject({ outcome: "synced", events: 0, rebuilt: true, error: null });
		expect((await state()).rebuild_version).toBe(REBUILD_VERSION + 1);
	});

	it("a chunk that stores events marks the derived tables stale in the same batch, so a crash before the rebuild still rebuilds next run", async () => {
		const F = DAO_CREATION_BLOCK + 4_999;
		// The metadata step throws (a D1 error stands in for a crash) after the chunk is written.
		const db = new Proxy(env.DB, {
			get(target, key) {
				if (key === "prepare") {
					return (sql: string) => {
						if (sql.startsWith("SELECT cid FROM metadata")) throw new Error("D1 unavailable");
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const mock = mockChain({ F, ipfs: false });
		const crashed = await sync({ ...env, DB: db }, { fetch: mock.fetch, now: () => NOW, log: () => {} });
		expect(crashed).toMatchObject({ outcome: "failed", rebuilt: false, error: "metadata: D1 unavailable" });
		expect(await state()).toMatchObject({ cursor_block: F, rebuild_version: 0 });
		expect(await count("plugins")).toBe(0);

		const next = await run({ F: F + 1, ipfs: false });
		expect(next.summary).toMatchObject({ events: 0, rebuilt: true });
		expect(await count("plugins")).toBeGreaterThan(0);
	});
});

describe("last_error", () => {
	it("keeps a pending check failure when checks did not run, and clears other errors on success", async () => {
		await synced(LAST + 100);
		await env.DB.prepare("UPDATE sync_state SET last_error = 'checks failed: x', checks_pending = 1, cursor_block = cursor_block - 1").run();
		// A run that stops short of F does not run the checks, so their failure stays.
		const { summary } = await run({ F: LAST + 100, ipfs: true }, { maxChunks: 0 });
		expect(summary.outcome).toBe("partial");
		expect((await state()).last_error).toBe("checks failed: x");

		await env.DB.prepare("UPDATE sync_state SET last_error = 'logs: earlier failure', checks_pending = 0").run();
		await run({ F: LAST + 100, ipfs: true });
		expect((await state()).last_error).toBeNull();
	});

	it("records a failed pin without moving anything else", async () => {
		await synced(LAST + 100);
		const before = await state();
		const fetch = async () => new Response("down", { status: 503 });
		const summary = await sync(env, { fetch, now: () => NOW, log: () => {} });
		expect(summary.outcome).toBe("failed");
		expect(summary.error).toMatch(/^pin: /);
		expect(await state()).toEqual({ ...before, last_error: summary.error });
	});
});

describe("log line", () => {
	it("each run emits exactly one structured line on console.log", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const mock = mockChain({ F: LAST + 100, ipfs: true });
			const outcomes: string[] = [];
			outcomes.push((await sync(env, { fetch: mock.fetch, now: () => NOW })).outcome);
			expect(spy).toHaveBeenCalledTimes(1);
			outcomes.push((await sync(env, { fetch: mock.fetch, now: () => NOW })).outcome);
			expect(spy).toHaveBeenCalledTimes(2);
			await env.DB.prepare("UPDATE sync_state SET lease_until = ?").bind(NOW + 1).run();
			outcomes.push((await sync(env, { fetch: mock.fetch, now: () => NOW })).outcome);
			expect(spy).toHaveBeenCalledTimes(3);
			expect(outcomes).toEqual(["synced", "unchanged", "leased"]);
			for (const [line] of spy.mock.calls) {
				const parsed = JSON.parse(String(line)) as SyncSummary;
				expect(parsed.event).toBe("sync");
				expect(Object.keys(parsed)).toEqual(Object.keys(JSON.parse(String(spy.mock.calls[0]?.[0]))));
			}
		} finally {
			spy.mockRestore();
		}
	});
});
