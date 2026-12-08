import { env } from "cloudflare:workers";
import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "../src/sync/dao";
import { SOURCE_TOPICS, rpcLog } from "../src/sync/events";
import {
	INITIAL_CHUNK_BLOCKS,
	LogFetchError,
	addressTopic,
	canonicalLogs,
	chunkFilters,
	fetchChunk,
	hashLogs,
	isRangeError,
	logChunks,
	matchesFilter,
	pluginSetupProcessorFilters,
	refetchChunk,
	requestFilter,
} from "../src/sync/logs";
import { BLOCKPI_HOST, MEV_BLOCKER_HOST, POCKET_HOST, PUBLICNODE_HOST, parseRpcUrls } from "../src/sync/providers";
import { RpcClient, RpcError } from "../src/sync/rpc";
import fixture from "./fixtures/aragon/logs.json";

// The production RPC_URLS from wrangler.jsonc: PublicNode, Pocket, MEV Blocker, BlockPI.
const providers = parseRpcUrls(env.RPC_URLS);

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean };

/** Real sb.dao.eth logs plus the synthetic and untracked ones, without the fixture's labels. */
const POOL: RawLog[] = [...fixture.logs, ...fixture.synthetic, fixture.untracked].map(({ event: _event, ...log }) => log as RawLog);

const DAO_CREATION = 26_329_757;
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const OLD_HEAD = 26_600_000;

type Filter = { fromBlock: string; toBlock: string; address: string[]; topics: (string[] | string | null)[] };
type Call = { host: string; method: string; params: unknown[] };

/** Whether a raw log matches an eth_getLogs filter, as a node evaluates it. */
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

interface HostBehaviour {
	/** Changes the logs this host returns (key order, a flipped byte, …). */
	transform?: (logs: RawLog[]) => unknown[];
	/** Returns a JSON-RPC error for this filter instead of logs. */
	error?: (filter: Filter) => { code: number; message: string } | undefined;
	/** Fails every request with HTTP 500. */
	down?: boolean;
}

/** A fetch that serves eth_getLogs from POOL and eth_getBlockByNumber from its blocks, per host. */
function mockChain(behaviour: Record<string, HostBehaviour> = {}, pool: RawLog[] = POOL) {
	const calls: Call[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		const host = new URL(url).hostname;
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
		calls.push({ host, method, params });
		const b = behaviour[host] ?? {};
		if (b.down) return new Response("down", { status: 500 });
		if (method === "eth_getLogs") {
			const filter = params[0] as Filter;
			const error = b.error?.(filter);
			if (error) return Response.json({ jsonrpc: "2.0", id, error });
			const logs = pool.filter((log) => matches(log, filter));
			return Response.json({ jsonrpc: "2.0", id, result: b.transform ? b.transform(logs) : logs });
		}
		if (method === "eth_getBlockByNumber") {
			const number = params[0] as string;
			const log = pool.find((l) => Number(l.blockNumber) === Number(number));
			const result = log ? { number, hash: log.blockHash, timestamp: `0x${(1_700_000_000 + Number(number) % 1000).toString(16)}` } : null;
			return Response.json({ jsonrpc: "2.0", id, result });
		}
		throw new Error(`unexpected ${method}`);
	};
	return { client: new RpcClient(providers, { fetch }), calls, fetch };
}

const getLogs = (calls: Call[]) => calls.filter((c) => c.method === "eth_getLogs");
const span = (call: Call) => {
	const f = call.params[0] as Filter;
	return Number(f.toBlock) - Number(f.fromBlock) + 1;
};
const hosts = (calls: Call[]) => [...new Set(getLogs(calls).map((c) => c.host))];

async function rejection(promise: Promise<unknown>): Promise<LogFetchError> {
	const error = await promise.then(
		(value) => ({ resolved: value }),
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(LogFetchError);
	return error as LogFetchError;
}

describe("chunk size", () => {
	it("starts at 5,000 blocks and halves to 2,500 then 1,250 on range errors", async () => {
		const rangeLimit = (filter: Filter) =>
			Number(filter.toBlock) - Number(filter.fromBlock) + 1 > 1_250 ? { code: -32602, message: "block range is too large" } : undefined;
		// Two of the three archive providers are limited, so only one answers until the range fits.
		const { client, calls } = mockChain({ [POCKET_HOST]: { error: rangeLimit }, [MEV_BLOCKER_HOST]: { error: rangeLimit } });

		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS, ADMIN] });

		const spans = getLogs(calls).map(span);
		expect(INITIAL_CHUNK_BLOCKS).toBe(5_000);
		expect(spans[0]).toBe(5_000);
		// Each size is tried on every capable provider before it halves.
		expect([...new Set(spans)]).toEqual([5_000, 2_500, 1_250]);
		expect(chunk).toMatchObject({ fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 1_249, size: 1_250 });
		expect(chunk.logs.length).toBeGreaterThan(0);
	});

	it("keeps the smaller size for the following chunks and covers the range without gaps", async () => {
		const rangeLimit = (filter: Filter) =>
			Number(filter.toBlock) - Number(filter.fromBlock) + 1 > 2_500 ? { code: -32005, message: "query exceeds limit" } : undefined;
		const { client } = mockChain({ [MEV_BLOCKER_HOST]: { error: rangeLimit }, [BLOCKPI_HOST]: { error: rangeLimit } });
		const chunks = [];
		for await (const chunk of logChunks(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 9_999, head: OLD_HEAD, watch: [] })) {
			chunks.push(chunk);
		}
		expect(chunks.map((c) => [c.fromBlock, c.toBlock])).toEqual([0, 1, 2, 3].map((i) => [DAO_CREATION + i * 2_500, DAO_CREATION + i * 2_500 + 2_499]));
	});

	it("gives up when a single block still gets a range error", async () => {
		const tooMany = { error: () => ({ code: -32005, message: "too many results" }) };
		const { client } = mockChain({ [POCKET_HOST]: tooMany, [MEV_BLOCKER_HOST]: tooMany, [BLOCKPI_HOST]: tooMany });
		const error = await rejection(fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }));
		expect(error.kind).toBe("range");
	});

	it("does not halve when two other capable providers serve the range a third rejects as too large", async () => {
		const { client, calls } = mockChain({ [POCKET_HOST]: { error: () => ({ code: -32005, message: "query returned more than 10000 results" }) } });
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] });
		expect(chunk).toMatchObject({ fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 4_999, size: 5_000 });
		expect(chunk.providers).toEqual([MEV_BLOCKER_HOST, BLOCKPI_HOST]);
		expect(new Set(getLogs(calls).map(span))).toEqual(new Set([5_000]));
	});

	it("treats a request quota as a provider failure, not a range error, and uses the other providers", async () => {
		// Pocket's answer to every request once its daily allowance is spent.
		const daily = { error: () => ({ code: -32000, message: "daily request limit reached for this endpoint" }) };
		const { client, calls } = mockChain({ [POCKET_HOST]: daily });

		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] });

		expect(chunk).toMatchObject({ fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 4_999, size: 5_000 });
		expect(chunk.providers).toEqual([MEV_BLOCKER_HOST, BLOCKPI_HOST]);
		expect(getLogs(calls).filter((c) => c.host === POCKET_HOST)).toHaveLength(1);
		expect(new Set(getLogs(calls).map(span))).toEqual(new Set([5_000]));
	});

	it("reports a request quota with only one other answering provider as a providers error, without halving", async () => {
		const daily = { error: () => ({ code: -32000, message: "daily request limit reached for this endpoint" }) };
		const { client, calls } = mockChain({ [POCKET_HOST]: daily, [BLOCKPI_HOST]: { down: true } });
		const error = await rejection(fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }));
		expect(error.kind).toBe("providers");
		expect(new Set(getLogs(calls).map(span))).toEqual(new Set([5_000]));
	});
});

describe("isRangeError", () => {
	const rpc = (message: string, code = -32000) => new RpcError("rpc", message, POCKET_HOST, code);

	it("recognises range and result-size errors", () => {
		for (const message of ["block range is too large", "query returned more than 10000 results", "exceed maximum block range: 5000", "too many results"]) {
			expect(isRangeError(rpc(message)), message).toBe(true);
		}
		expect(isRangeError(rpc("anything", -32005))).toBe(true);
		expect(isRangeError(new RpcError("too_large", "response too large", POCKET_HOST))).toBe(true);
	});

	it("does not treat rate limits or request quotas as range errors", () => {
		for (const message of [
			"daily request limit reached for this endpoint",
			"rate limit exceeded",
			"Too Many Requests",
			"monthly quota exceeded",
			"exceeded the maximum number of requests per second",
			"not enough credits",
			"over capacity",
		]) {
			expect(isRangeError(rpc(message)), message).toBe(false);
			expect(isRangeError(rpc(message, -32005)), message).toBe(false);
		}
		expect(isRangeError(new RpcError("timeout", "max time exceeded", POCKET_HOST))).toBe(false);
	});
});

describe("two-provider check", () => {
	it("hashes the canonical fields, so key order and hex case do not matter", async () => {
		const reorder = (logs: RawLog[]) =>
			logs.map((log) => Object.fromEntries(Object.entries({ ...log, blockHash: log.blockHash.toUpperCase().replace("0X", "0x") }).reverse()));
		const { client } = mockChain({ [MEV_BLOCKER_HOST]: { transform: reorder } });

		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS, ADMIN] });

		expect(chunk.providers).toEqual([POCKET_HOST, MEV_BLOCKER_HOST]);
		expect(chunk.logs.length).toBe(10);
		const original = POOL.filter((l) => Number(l.blockNumber) <= DAO_CREATION + 4_999).map((l) => rpcLog.parse(l));
		const reordered = reorder(POOL.filter((l) => Number(l.blockNumber) <= DAO_CREATION + 4_999)).map((l) => rpcLog.parse(l));
		expect(await hashLogs(reordered)).toBe(await hashLogs(original));
		expect(await hashLogs(chunk.logs)).toBe(chunk.hash);
	});

	it("returns a mismatch and no logs when one byte of one log's data differs", async () => {
		const flip = (logs: RawLog[]) =>
			logs.map((log, i) => (i === 0 ? { ...log, data: `${log.data.slice(0, -2)}${log.data.endsWith("ff") ? "fe" : "ff"}` } : log));
		const { client } = mockChain({ [MEV_BLOCKER_HOST]: { transform: flip } });
		const error = await rejection(fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }));
		expect(error.kind).toBe("mismatch");
	});

	it("serialises the plan's fields in a fixed order", () => {
		const log = rpcLog.parse(POOL[0]);
		expect(JSON.parse(canonicalLogs([log]))).toEqual([[log.blockHash, log.logIndex, log.transactionHash, log.address, log.topics, log.data]]);
	});
});

describe("provider choice", () => {
	it("serves a range older than 10,000 blocks from two of Pocket, MEV Blocker and BlockPI, never PublicNode", async () => {
		const { client, calls } = mockChain();
		await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 4_999, head: DAO_CREATION + 4_999 + 10_001, watch: [DAO_ADDRESS] });
		const used = hosts(calls);
		expect(used).toHaveLength(2);
		for (const host of used) expect([POCKET_HOST, MEV_BLOCKER_HOST, BLOCKPI_HOST]).toContain(host);
		expect(calls.some((c) => c.host === PUBLICNODE_HOST)).toBe(false);
	});

	it("falls back to BlockPI when one archive provider is down, still never PublicNode", async () => {
		const { client, calls } = mockChain({ [POCKET_HOST]: { down: true } });
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] });
		expect(chunk.providers).toEqual([MEV_BLOCKER_HOST, BLOCKPI_HOST]);
		expect(calls.some((c) => c.host === PUBLICNODE_HOST)).toBe(false);
	});

	it("serves a range within the last 10,000 blocks from PublicNode and exactly one other provider", async () => {
		const { client, calls } = mockChain();
		const head = DAO_CREATION + 9_000;
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: head, head, watch: [DAO_ADDRESS] });
		const used = hosts(calls);
		expect(used).toHaveLength(2);
		expect(used).toContain(PUBLICNODE_HOST);
		expect(chunk.providers[0]).toBe(PUBLICNODE_HOST);
	});

	it("returns an error and no logs with only one capable provider", async () => {
		const { fetch } = mockChain();
		const single = new RpcClient(parseRpcUrls(`https://${POCKET_HOST}`), { fetch });
		expect((await rejection(fetchChunk(single, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }))).kind).toBe("providers");

		// PublicNode is configured but cannot serve an old range, so only Pocket is capable.
		const { fetch: fetch2, calls } = mockChain();
		const pair = new RpcClient(parseRpcUrls(`https://${PUBLICNODE_HOST},https://${POCKET_HOST}`), { fetch: fetch2 });
		expect((await rejection(fetchChunk(pair, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }))).kind).toBe("providers");
		expect(calls).toHaveLength(0);
	});

	it("returns an error and no logs when only one capable provider answers", async () => {
		const { client } = mockChain({ [MEV_BLOCKER_HOST]: { down: true }, [BLOCKPI_HOST]: { down: true } });
		const error = await rejection(fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [DAO_ADDRESS] }));
		expect(error.kind).toBe("providers");
		expect(error.attempts).toHaveLength(2);
	});
});

describe("filters", () => {
	it("selects the PluginSetupProcessor's events by the DAO address in their indexed dao topic", async () => {
		const daoTopic = "0x000000000000000000000000652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd";
		expect(addressTopic("0x652B000000000000000000000000000000000000")).toBe("0x000000000000000000000000652b000000000000000000000000000000000000");
		const psp = pluginSetupProcessorFilters();
		expect(psp).toHaveLength(2);
		for (const filter of psp) expect(filter.address).toEqual([PLUGIN_SETUP_PROCESSOR_ADDRESS]);
		// InstallationPrepared(sender indexed, dao indexed, …): dao is topic 2.
		const prepared = SOURCE_TOPICS.pluginSetupProcessor[0];
		const byPrepared = psp.find((f) => (f.topics[0] as string[]).includes(prepared!))!;
		expect(byPrepared.topics).toEqual([[prepared], null, daoTopic]);
		// The applied events index dao first: topic 1.
		const applied = psp.find((f) => f !== byPrepared)!;
		expect(applied.topics[1]).toBe(daoTopic);
		expect((applied.topics[0] as string[]).sort()).toEqual(SOURCE_TOPICS.pluginSetupProcessor.slice(1).sort());

		// Another DAO's installation, in the same range, at both dao positions.
		const OTHER = "0x0000000000000000000000001111111111111111111111111111111111111111";
		const ours = POOL.filter((log) => log.address.toLowerCase() === PLUGIN_SETUP_PROCESSOR_ADDRESS && Number(log.blockNumber) < DAO_CREATION + INITIAL_CHUNK_BLOCKS);
		expect(ours).toHaveLength(2);
		const foreign = ours.map((log, i) => {
			const topics = [...log.topics];
			if (topics[0] === prepared) topics[2] = OTHER;
			else topics[1] = OTHER;
			return { ...log, topics, logIndex: `0x${(Number(log.logIndex) + 100 + i).toString(16)}` };
		});
		const { client, calls } = mockChain({}, [...POOL, ...foreign]);
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: OLD_HEAD, head: OLD_HEAD, watch: [] });

		expect(chunk.toBlock).toBe(DAO_CREATION + INITIAL_CHUNK_BLOCKS - 1);
		// One eth_getLogs per provider, filtered by address and topic0 only.
		expect(getLogs(calls)).toHaveLength(2);
		for (const call of getLogs(calls)) {
			const filter = call.params[0] as Filter;
			expect(filter.address).toEqual([PLUGIN_SETUP_PROCESSOR_ADDRESS]);
			expect(filter.topics).toHaveLength(1);
			expect([...(filter.topics[0] as string[])].sort()).toEqual([...SOURCE_TOPICS.pluginSetupProcessor].sort());
		}
		// The real InstallationPrepared and InstallationApplied logs of sb.dao.eth are kept; the other DAO's are not.
		expect(chunk.logs.map((l) => [l.address, l.logIndex])).toEqual(ours.map((l) => [PLUGIN_SETUP_PROCESSOR_ADDRESS, Number(l.logIndex)]));
	});

	it("sends the watch list and the PluginSetupProcessor as one eth_getLogs request per provider", async () => {
		const { client, calls } = mockChain();
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 4_999, head: OLD_HEAD, watch: [DAO_ADDRESS, ADMIN, GCP] });
		const requests = getLogs(calls);
		expect(requests).toHaveLength(2);
		expect(new Set(requests.map((c) => c.host)).size).toBe(2);
		const filter = requests[0]!.params[0] as Filter;
		expect([...filter.address].sort()).toEqual([DAO_ADDRESS.toLowerCase(), ADMIN, GCP, PLUGIN_SETUP_PROCESSOR_ADDRESS].sort());
		expect(filter.topics).toHaveLength(1);
		expect(chunkFilters([DAO_ADDRESS, ADMIN, GCP])).toHaveLength(3);
		expect(requestFilter(chunkFilters([DAO_ADDRESS, ADMIN, GCP]))).toEqual({ address: filter.address, topics: filter.topics });

		// Exactly the logs that one of the selection filters matches.
		const selection = chunkFilters([DAO_ADDRESS, ADMIN, GCP]);
		const expected = POOL.filter((log) => {
			const block = Number(log.blockNumber);
			return block >= DAO_CREATION && block <= DAO_CREATION + 4_999 && selection.some((f) => matchesFilter(log as { address: Hex; topics: Hex[] }, f));
		}).map((log) => [Number(log.blockNumber), Number(log.logIndex)]);
		expect(expected.length).toBeGreaterThan(0);
		expect(chunk.logs.map((l) => [l.blockNumber, l.logIndex])).toEqual(expected.sort((x, y) => x[0]! - y[0]! || x[1]! - y[1]!));
	});

	it("filters the watch list by tracked topic0 only", async () => {
		const { client } = mockChain();
		const chunk = await fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION, head: OLD_HEAD, watch: [DAO_ADDRESS], pluginSetupProcessor: false });
		// TrustedForwarderSet (log 233) is in the same block but not tracked.
		expect(chunk.logs.map((l) => l.logIndex)).toEqual([232, 234, 235, 252]);
	});
});

describe("block timestamps", () => {
	it("makes one eth_getBlockByNumber per block with logs and stamps every log", async () => {
		const { client, calls } = mockChain();
		const chunk = await fetchChunk(client, {
			fromBlock: DAO_CREATION,
			toBlock: DAO_CREATION + 11,
			head: OLD_HEAD,
			watch: [DAO_ADDRESS],
			pluginSetupProcessor: false,
		});
		expect(chunk.logs).toHaveLength(5);
		expect(new Set(chunk.logs.map((l) => l.blockNumber))).toEqual(new Set([DAO_CREATION, DAO_CREATION + 11]));
		const blockCalls = calls.filter((c) => c.method === "eth_getBlockByNumber");
		expect(blockCalls).toHaveLength(2);
		for (const call of blockCalls) expect(chunk.providers).toContain(call.host);
		for (const log of chunk.logs) expect(log.time).toBe(1_700_000_000 + (log.blockNumber % 1000));
	});

	it("makes no eth_getBlockByNumber call for an empty chunk", async () => {
		const { client, calls } = mockChain();
		const chunk = await fetchChunk(client, { fromBlock: 1_000_000, toBlock: 1_004_999, head: OLD_HEAD, watch: [DAO_ADDRESS] });
		expect(chunk.logs).toEqual([]);
		expect(calls.filter((c) => c.method === "eth_getBlockByNumber")).toHaveLength(0);
	});

	it("rejects a block whose hash differs from the verified logs", async () => {
		const pool = POOL.slice(0, 1);
		const { fetch } = mockChain({}, pool);
		const lying = async (url: string, init?: RequestInit) => {
			const response = await fetch(url, init);
			const body = (await response.json()) as { id: number; result: { hash?: string } };
			if (JSON.parse(String(init?.body)).method === "eth_getBlockByNumber") body.result.hash = `0x${"00".repeat(32)}`;
			return Response.json(body);
		};
		const client = new RpcClient(providers, { fetch: lying });
		await expect(fetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION, head: OLD_HEAD, watch: [DAO_ADDRESS] })).rejects.toThrow(/every provider failed/);
	});
});

describe("refetch for new addresses", () => {
	it("fetches the same range for the extra addresses only, verified and timestamped", async () => {
		const { client, calls } = mockChain();
		const logs = await refetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION + 4_999, head: OLD_HEAD, addresses: [GCP] });
		expect(logs.map((l) => l.address)).toEqual(Array(4).fill(GCP));
		expect(logs.every((l) => typeof l.time === "number")).toBe(true);
		const filters = getLogs(calls).map((c) => c.params[0] as Filter);
		for (const filter of filters) {
			expect(filter.address).toEqual([GCP]);
			expect([filter.fromBlock, filter.toBlock]).toEqual([`0x${DAO_CREATION.toString(16)}`, `0x${(DAO_CREATION + 4_999).toString(16)}`]);
		}
		expect(hosts(calls)).toHaveLength(2);
	});

	it("returns nothing for no addresses", async () => {
		const { client, calls } = mockChain();
		expect(await refetchChunk(client, { fromBlock: DAO_CREATION, toBlock: DAO_CREATION, head: OLD_HEAD, addresses: [] })).toEqual([]);
		expect(calls).toHaveLength(0);
	});
});
