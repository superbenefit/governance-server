import { env } from "cloudflare:workers";
import type { Hex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REBUILD_VERSION } from "../src/sync/apply";
import { DAO_CREATION_BLOCK } from "../src/sync/dao";
import { sanitizeDescription } from "../src/sync/sanitize";
import { type SyncOptions, type SyncSummary, sync } from "../src/sync/sync";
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
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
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
			// ENS lookups: no primary name.
			return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } });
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

const TABLES = ["events", "dao", "plugins", "members", "permissions", "proposals", "activities", "metadata", "names"];

async function reset() {
	await env.DB.batch([
		...TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
		env.DB.prepare("UPDATE sync_state SET cursor_block = NULL, last_run_at = NULL, last_error = NULL, rebuild_version = 0"),
	]);
}

type State = { cursor_block: number | null; last_run_at: number | null; last_error: string | null; rebuild_version: number };
// The chain sync's columns; the documents columns belong to ingestDocuments().
const state = async () => (await env.DB.prepare("SELECT cursor_block, last_error, rebuild_version, last_run_at FROM sync_state").first<State>())!;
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

/** The full history synced to F. */
async function synced(F = LAST + 100, ipfs = true): Promise<SyncSummary> {
	const { summary } = await run({ F, ipfs });
	expect(summary.outcome).toBe("synced");
	// Every member's name looked up, so later runs have none due.
	await env.DB.prepare("INSERT OR REPLACE INTO names (address, ens, resolved_at) SELECT DISTINCT address, NULL, ? FROM members").bind(NOW).run();
	return summary;
}

beforeEach(reset);

describe("full run", () => {
	it("backfills the real history from the DAO creation block in one run", async () => {
		const F = LAST + 100;
		const { summary, calls } = await run({ F, ipfs: true });
		expect(summary).toMatchObject({ outcome: "synced", pin: F, cursor_before: null, cursor: F, behind: 0, events: POOL.length, rebuilt: true, archived: 4, error: null });
		expect(getLogs(calls)[0]?.params[0]).toMatchObject({ fromBlock: hex(DAO_CREATION_BLOCK) });
		expect(await count("events")).toBe(POOL.length);
		expect(await state()).toEqual({ cursor_block: F, last_run_at: NOW, last_error: null, rebuild_version: REBUILD_VERSION });
		expect(await count("plugins")).toBe(4);
		expect(await count("proposals")).toBeGreaterThan(0);
		expect(await count("members")).toBeGreaterThan(0);
		// The four Admin proposals are archived EXECUTED with their creation and
		// execution activities; GCP-1 waits for its plugin's metadata (not in the
		// IPFS fixtures) and stays OPEN.
		const statuses = await env.DB.prepare("SELECT slug, status FROM proposals ORDER BY slug").all<{ slug: string; status: string }>();
		expect(statuses.results).toEqual([
			{ slug: `${GCP}-1`, status: "OPEN" },
			{ slug: "ADMIN-1", status: "EXECUTED" },
			{ slug: "ADMIN-2", status: "EXECUTED" },
			{ slug: "ADMIN-3", status: "EXECUTED" },
			{ slug: "ADMIN-4", status: "EXECUTED" },
		]);
		expect(await count("activities")).toBe(8);
		// Archiving Admin proposals needs no read.
		expect(calls.filter((c) => c.method === "eth_call" && (c.params[0] as { to: string }).to.toLowerCase() === ADMIN)).toEqual([]);
	});
});

describe("no new blocks", () => {
	it("a run where F equals the stored cursor fetches no logs, retries pending metadata and records the run", async () => {
		const F = LAST + 100;
		await synced(F);
		const before = await state();
		const { summary, calls, ipfs } = await run({ F, ipfs: true }, { now: () => NOW + 60 });
		expect(summary).toMatchObject({ outcome: "synced", chunks: 0, events: 0, rebuilt: false, archived: 0, error: null });
		expect(getLogs(calls)).toEqual([]);
		for (const cid of ipfs) expect(IPFS[cid]).toBeUndefined();
		expect(await state()).toEqual({ ...before, last_run_at: NOW + 60 });
	});
});

describe("idle run", () => {
	it("makes the pin and one empty log range from one provider, and writes only the sync_state row", async () => {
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
		expect(summary).toMatchObject({ outcome: "synced", chunks: 1, events: 0, rebuilt: false, archived: 0, names_resolved: 0, error: null });

		// RPC: the pin, then one eth_getLogs over the one range LAST+101..F.
		expect(mock.calls[0]).toMatchObject({ method: "eth_getBlockByNumber", params: ["finalized", false] });
		const logs = getLogs(mock.calls);
		expect(mock.calls.slice(1)).toEqual(logs);
		for (const call of logs) expect(call.params[0]).toMatchObject({ fromBlock: hex(LAST + 101), toBlock: hex(F) });
		// One request covers the watch list and the PluginSetupProcessor: two RPC calls in all.
		expect(logs).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
		expect(summary.requests - mock.ipfs.length).toBe(2);
		// IPFS: only the CIDs still pending (not in the fixture) are retried (§8 "IPFS down").
		expect(mock.ipfs.length).toBeGreaterThan(0);
		for (const cid of mock.ipfs) expect(IPFS[cid]).toBeUndefined();

		// D1: one row written, the sync_state row, by the record step: no other table changes.
		const writes = prepared.filter((sql) => /^(INSERT|UPDATE|DELETE)/i.test(sql));
		expect(writes).toEqual(["UPDATE sync_state SET cursor_block = ?, last_run_at = ?, last_error = ?"]);
		const after = await snapshot();
		for (const table of TABLES) expect(after[table]).toEqual(before[table]);
		expect(await state()).toMatchObject({ cursor_block: F, last_run_at: NOW + 900, last_error: null });
	});
});

describe("backfill", () => {
	it("a run that stops with the cursor short of F skips the archive step", async () => {
		const F = LAST + 100;
		const { summary } = await run({ F, ipfs: true }, { maxChunks: 2 });
		expect(summary).toMatchObject({ outcome: "partial", chunks: 2, cursor: DAO_CREATION_BLOCK + 9_999, rebuilt: true, archived: null });
		expect(await state()).toMatchObject({ cursor_block: DAO_CREATION_BLOCK + 9_999, last_run_at: NOW, last_error: null, rebuild_version: REBUILD_VERSION });

		const next = await run({ F, ipfs: true });
		expect(next.summary).toMatchObject({ outcome: "synced", cursor_before: DAO_CREATION_BLOCK + 9_999, archived: 4 });
		expect(getLogs(next.calls)[0]?.params[0]).toMatchObject({ fromBlock: hex(DAO_CREATION_BLOCK + 10_000) });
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
		const failing = Object.fromEntries(["ethereum-rpc.publicnode.com", "eth.api.pocket.network", "rpc.mevblocker.io", "ethereum.public.blockpi.network"].map((h) => [h, down]));
		const first = await run({ F, ipfs: false, logs: failing });
		expect(first.summary).toMatchObject({ outcome: "failed", chunks: 2, cursor: DAO_CREATION_BLOCK + 9_999 });
		expect(first.summary.error).toMatch(/^logs: /);
		const stored = await eventKeys();
		expect(stored).toEqual(expected.filter((key) => Number(key.split(":")[0]) <= DAO_CREATION_BLOCK + 9_999));
		expect(stored.length).toBeGreaterThan(0);
		expect(await state()).toMatchObject({ cursor_block: DAO_CREATION_BLOCK + 9_999, last_error: first.summary.error, last_run_at: NOW });
		expect(first.summary.archived).toBeNull();

		const second = await run({ F, ipfs: false });
		expect(second.summary).toMatchObject({ outcome: "synced", cursor_before: DAO_CREATION_BLOCK + 9_999, cursor: F });
		expect(getLogs(second.calls)[0]?.params[0]).toMatchObject({ fromBlock: third });
		expect(await eventKeys()).toEqual(expected);
		expect((await state()).last_error).toBeNull();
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

	it("storing metadata marks the derived tables stale in the same batch, so a crash before the rebuild still rebuilds before anything is archived", async () => {
		const F = LAST + 100;
		await synced(F, false);
		const db = new Proxy(env.DB, {
			get(target, key) {
				if (key === "prepare") {
					return (sql: string) => {
						if (sql.startsWith("SELECT cid, json FROM metadata")) throw new Error("D1 unavailable");
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const title = async (cid: string) =>
			(await env.DB.prepare("SELECT title FROM proposals WHERE metadata_cid = ?").bind(cid).first<{ title: string | null }>())?.title ?? null;
		expect(await title(GCP_1_CID)).toBeNull();
		const mock = mockChain({ F: F + 1, ipfs: true });
		const crashed = await sync({ ...env, DB: db }, { fetch: mock.fetch, now: () => NOW, log: () => {} });
		expect(crashed).toMatchObject({ outcome: "failed", rebuilt: false, error: "rebuild: D1 unavailable" });
		expect(await title(GCP_1_CID)).toBeNull();
		expect(crashed.metadata_stored).toBeGreaterThan(0);
		expect(await state()).toMatchObject({ rebuild_version: 0 });

		const next = await run({ F: F + 2, ipfs: true });
		expect(next.summary).toMatchObject({ outcome: "synced", events: 0, metadata_stored: 0, rebuilt: true });
		expect(await title(GCP_1_CID)).not.toBeNull();
		// Every proposal archived with verified metadata was archived after the rebuild that read it.
		const frozen = await env.DB.prepare(
			"SELECT p.slug FROM proposals p JOIN metadata m ON m.cid = p.metadata_cid WHERE p.status <> 'OPEN' AND m.json IS NOT NULL AND p.title IS NULL",
		).all();
		expect(frozen.results).toEqual([]);
		expect(next.summary.archived).toBeGreaterThan(0);
	});
});

describe("last_run_at and last_error", () => {
	it("every run writes last_run_at, and a run without errors clears last_error", async () => {
		await synced(LAST + 100);
		await env.DB.prepare("UPDATE sync_state SET last_error = 'logs: earlier failure'").run();
		await run({ F: LAST + 200, ipfs: true }, { now: () => NOW + 120 });
		expect(await state()).toMatchObject({ last_run_at: NOW + 120, last_error: null });
	});

	it("records a failed pin with the run's time, without moving anything else", async () => {
		await synced(LAST + 100);
		const before = await state();
		const fetch = async () => new Response("down", { status: 503 });
		const summary = await sync(env, { fetch, now: () => NOW + 60, log: () => {} });
		expect(summary.outcome).toBe("failed");
		expect(summary.error).toMatch(/^pin: /);
		expect(await state()).toEqual({ ...before, last_run_at: NOW + 60, last_error: summary.error });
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
			outcomes.push((await sync(env, { fetch: async () => new Response("down", { status: 503 }), now: () => NOW })).outcome);
			expect(spy).toHaveBeenCalledTimes(3);
			expect(outcomes).toEqual(["synced", "synced", "failed"]);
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
