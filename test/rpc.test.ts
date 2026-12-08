import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	BLOCKPI_HOST,
	MEV_BLOCKER_HOST,
	POCKET_HOST,
	PUBLICNODE_HOST,
	canServeLogs,
	canServeState,
	logRangeLimit,
	parseRpcUrls,
} from "../src/sync/providers";
import { RpcClient, RpcError, blockNumber } from "../src/sync/rpc";

// The production RPC_URLS from wrangler.jsonc, in its order.
const providers = parseRpcUrls(env.RPC_URLS);

const FINALIZED = {
	number: "0x191aa58",
	hash: "0xAB12000000000000000000000000000000000000000000000000000000000cd3",
	timestamp: "0x6938a1f3",
	parentHash: "0x" + "11".repeat(32),
	transactions: [],
};

type Handler = (request: { method: string; params: unknown[]; id: number }, init?: RequestInit) => Response | Promise<Response>;

/** A fetch that routes each JSON-RPC request to a handler by hostname and records the order of hosts. */
function mockProviders(handlers: Record<string, Handler>) {
	const calls: { host: string; method: string; params: unknown[] }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		const host = new URL(url).hostname;
		const request = JSON.parse(String(init?.body)) as { method: string; params: unknown[]; id: number };
		calls.push({ host, method: request.method, params: request.params });
		const handler = handlers[host];
		if (!handler) throw new TypeError(`unreachable host ${host}`);
		return handler(request, init);
	};
	return { fetch, calls };
}

const result =
	(value: unknown): Handler =>
	({ id }) =>
		Response.json({ jsonrpc: "2.0", id, result: value });

const hang: Handler = (_request, init) =>
	new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

async function failure(promise: Promise<unknown>): Promise<RpcError> {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(RpcError);
	return error as RpcError;
}

describe("providers", () => {
	it("parses RPC_URLS in order with the §4 capabilities", () => {
		expect(providers.map((p) => p.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST, MEV_BLOCKER_HOST, BLOCKPI_HOST]);
		expect(providers.map((p) => p.capabilities.name)).toEqual(["PublicNode", "Pocket", "MEV Blocker", "BlockPI"]);
	});

	it("reports PublicNode as unable to serve logs older than 10,000 blocks", () => {
		const [publicNode, pocket, mevBlocker, blockPi] = providers as [never, never, never, never];
		const head = 24_000_000;
		expect(canServeLogs(publicNode, head - 10_000, head)).toBe(true);
		expect(canServeLogs(publicNode, head - 10_001, head)).toBe(false);
		expect(canServeLogs(publicNode, 26_329_757 - 100_000, 26_329_757)).toBe(false);
		for (const full of [pocket, mevBlocker, blockPi]) expect(canServeLogs(full, 0, head)).toBe(true);
	});

	it("reports the log range limits of BlockPI and MEV Blocker", () => {
		const byHost = Object.fromEntries(providers.map((p) => [p.host, p]));
		expect(logRangeLimit(byHost[BLOCKPI_HOST]!)).toBe(5_000);
		expect(logRangeLimit(byHost[MEV_BLOCKER_HOST]!)).toBe(10_000);
		expect(logRangeLimit(byHost[POCKET_HOST]!)).toBeNull();
	});

	it("reports state windows", () => {
		const byHost = Object.fromEntries(providers.map((p) => [p.host, p]));
		expect(canServeState(byHost[PUBLICNODE_HOST]!, 1_000 - 66, 1_000)).toBe(true);
		expect(canServeState(byHost[PUBLICNODE_HOST]!, 1_000 - 101, 1_000)).toBe(false);
		expect(canServeState(byHost[BLOCKPI_HOST]!, 1_000 - 129, 1_000)).toBe(false);
		expect(canServeState(byHost[POCKET_HOST]!, 0, 1_000)).toBe(true);
	});

	it("treats an unknown host as full history and keeps it in order", () => {
		const parsed = parseRpcUrls(" https://rpc.example.org/key-less , https://ethereum-rpc.publicnode.com ,");
		expect(parsed.map((p) => p.host)).toEqual(["rpc.example.org", PUBLICNODE_HOST]);
		expect(parsed[0]!.capabilities).toMatchObject({ logHistoryBlocks: null, logRangeLimit: null, stateHistoryBlocks: null });
	});

	it("rejects an empty or non-https RPC_URLS", () => {
		expect(() => parseRpcUrls(" , ")).toThrow();
		expect(() => parseRpcUrls("http://ethereum-rpc.publicnode.com")).toThrow();
		expect(() => parseRpcUrls("not a url")).toThrow();
	});
});

describe("pin", () => {
	it("requests the finalized block from PublicNode first", async () => {
		const mock = mockProviders({ [PUBLICNODE_HOST]: result(FINALIZED) });
		const client = new RpcClient(providers, { fetch: mock.fetch });
		await expect(client.pin()).resolves.toEqual({
			number: 0x191aa58,
			hash: FINALIZED.hash.toLowerCase(),
			timestamp: 0x6938a1f3,
		});
		expect(mock.calls).toEqual([{ host: PUBLICNODE_HOST, method: "eth_getBlockByNumber", params: ["finalized", false] }]);
	});

	it("asks PublicNode first even when it is not first in RPC_URLS", async () => {
		const reordered = parseRpcUrls(`https://${POCKET_HOST},https://${PUBLICNODE_HOST}`);
		const mock = mockProviders({ [PUBLICNODE_HOST]: result(FINALIZED), [POCKET_HOST]: result(FINALIZED) });
		await new RpcClient(reordered, { fetch: mock.fetch }).pin();
		expect(mock.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST]);
	});

	it("retries on the next provider when PublicNode times out", async () => {
		const mock = mockProviders({ [PUBLICNODE_HOST]: hang, [POCKET_HOST]: result(FINALIZED) });
		const client = new RpcClient(providers, { fetch: mock.fetch, timeoutMs: 20 });
		const pin = await client.pin();
		expect(pin.number).toBe(0x191aa58);
		expect(mock.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST]);
	});

	it("falls back when a provider returns a null block", async () => {
		const mock = mockProviders({ [PUBLICNODE_HOST]: result(null), [POCKET_HOST]: result(FINALIZED) });
		const pin = await new RpcClient(providers, { fetch: mock.fetch }).pin();
		expect(pin.hash).toBe(FINALIZED.hash.toLowerCase());
		expect(mock.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST]);
	});

	it("rejects a block that fails its schema and tries the next provider", async () => {
		const mock = mockProviders({
			[PUBLICNODE_HOST]: result({ ...FINALIZED, hash: "0x1234" }),
			[POCKET_HOST]: result({ ...FINALIZED, number: 42 }),
			[MEV_BLOCKER_HOST]: result(FINALIZED),
		});
		const pin = await new RpcClient(providers, { fetch: mock.fetch }).pin();
		expect(pin.number).toBe(0x191aa58);
		expect(mock.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST, MEV_BLOCKER_HOST]);
	});
});

describe("call", () => {
	it("throws 'unavailable' when every provider returns null, never an empty value", async () => {
		const mock = mockProviders(Object.fromEntries(providers.map((p) => [p.host, result(null)])));
		const client = new RpcClient(providers, { fetch: mock.fetch });
		const error = await failure(client.call("eth_getBlockByNumber", ["0x1", false], z.object({ number: blockNumber })));
		expect(error.kind).toBe("unavailable");
		expect(error.attempts.map((a) => [a.provider, a.kind])).toEqual(providers.map((p) => [p.host, "unavailable"]));
	});

	it("reports a null result from a single provider as 'unavailable'", async () => {
		const mock = mockProviders({ [PUBLICNODE_HOST]: result(null) });
		const client = new RpcClient(providers, { fetch: mock.fetch });
		const error = await failure(client.callOn(providers[0]!, "eth_getCode", ["0x00", "latest"], z.string()));
		expect(error.kind).toBe("unavailable");
		expect(error.provider).toBe(PUBLICNODE_HOST);
	});

	it("aborts an oversized response without parsing it and falls back", async () => {
		let parsed = false;
		const big: Handler = ({ id }) => {
			const body = JSON.stringify({ jsonrpc: "2.0", id, result: "0x" + "00".repeat(1_000) });
			return new Response(body, { headers: { "content-type": "application/json" } });
		};
		const schema = z.string().transform((value) => {
			parsed = true;
			return value;
		});
		const mock = mockProviders({ [PUBLICNODE_HOST]: big, [POCKET_HOST]: result("0x01") });
		const client = new RpcClient(providers, { fetch: mock.fetch, maxBytes: 512 });
		await expect(client.call("eth_call", [], schema)).resolves.toBe("0x01");

		parsed = false;
		const error = await failure(client.callOn(providers[0]!, "eth_call", [], schema));
		expect(error.kind).toBe("too_large");
		expect(parsed).toBe(false);
	});

	it("aborts a call that exceeds the timeout", async () => {
		let signal: AbortSignal | null | undefined;
		const mock = mockProviders({
			[PUBLICNODE_HOST]: (request, init) => {
				signal = init?.signal;
				return hang(request, init);
			},
		});
		const client = new RpcClient(providers, { fetch: mock.fetch, timeoutMs: 20 });
		const error = await failure(client.callOn(providers[0]!, "eth_blockNumber", [], blockNumber));
		expect(error.kind).toBe("timeout");
		expect(signal?.aborted).toBe(true);
	});

	it("falls back on a JSON-RPC error, an HTTP error and a mismatched id", async () => {
		const mock = mockProviders({
			[PUBLICNODE_HOST]: ({ id }) => Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "header not found" } }),
			[POCKET_HOST]: () => new Response("busy", { status: 503 }),
			[MEV_BLOCKER_HOST]: ({ id }) => Response.json({ jsonrpc: "2.0", id: id + 1000, result: "0x5" }),
			[BLOCKPI_HOST]: result("0x5"),
		});
		const client = new RpcClient(providers, { fetch: mock.fetch });
		await expect(client.call("eth_blockNumber", [], blockNumber)).resolves.toBe(5);
		expect(mock.calls.map((c) => c.host)).toEqual(providers.map((p) => p.host));
	});

	it("keeps a JSON-RPC error's data and stops at an error marked final", async () => {
		const reverted: Handler = ({ id }) =>
			Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x7199966d" } });
		const mock = mockProviders(Object.fromEntries(providers.map((p) => [p.host, reverted])));
		const client = new RpcClient(providers, { fetch: mock.fetch });

		const final = await failure(client.call("eth_call", [], z.unknown(), { final: (e) => e.code === 3 }));
		expect(final).toMatchObject({ kind: "rpc", code: 3, data: "0x7199966d", provider: PUBLICNODE_HOST });
		expect(mock.calls).toHaveLength(1);

		const aggregate = await failure(client.call("eth_call", [], z.unknown()));
		expect(aggregate.kind).toBe("unavailable");
		expect(aggregate.attempts.map((a) => a.data)).toEqual(providers.map(() => "0x7199966d"));
		expect(mock.calls).toHaveLength(1 + providers.length);
	});

	it("tries only capable providers", async () => {
		const mock = mockProviders(Object.fromEntries(providers.map((p) => [p.host, result("0x7")])));
		const client = new RpcClient(providers, { fetch: mock.fetch });
		const head = 30_000_000;
		await client.call("eth_blockNumber", [], blockNumber, { capable: (p) => canServeLogs(p, head - 50_000, head) });
		expect(mock.calls.map((c) => c.host)).toEqual([POCKET_HOST]);

		const error = await failure(client.call("eth_blockNumber", [], blockNumber, { capable: () => false }));
		expect(error.kind).toBe("unavailable");
	});
});
