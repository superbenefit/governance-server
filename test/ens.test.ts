import { env } from "cloudflare:workers";
import {
	type Hex,
	decodeFunctionData,
	encodeAbiParameters,
	encodeErrorResult,
	encodeFunctionResult,
	parseAbi,
	toFunctionSelector,
	zeroAddress,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ENS_MAX_PER_RUN,
	ENS_REFRESH_SECONDS,
	dueAddresses,
	ensClient,
	lookupName,
	resolveNames,
} from "../src/sync/ens";
import { parseRpcUrls } from "../src/sync/providers";
import { RpcClient } from "../src/sync/rpc";

// The production RPC_URLS from wrangler.jsonc, in its order.
const providers = parseRpcUrls(env.RPC_URLS);

const NOW = 1_765_000_000;
const DAY = 24 * 60 * 60;
const UNIVERSAL_RESOLVER = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee";
const PLUGIN = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";

// The Universal Resolver's reverse function and errors, as viem calls them.
const reverseAbi = parseAbi([
	"function reverseWithGateways(bytes reverseName, uint256 coinType, string[] gateways) view returns (string resolvedName, address resolver, address reverseResolver)",
	"error ResolverNotFound(bytes name)",
	"error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
]);

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;

type Answer = { name: string } | { revert: "none" } | { revert: "offchain" };
type Request = { method: string; params: unknown[]; id: number };

/**
 * A mock chain answering reverseWithGateways on the Universal Resolver:
 * a name, a ResolverNotFound revert (no name) or an OffchainLookup revert
 * pointing at a URL the contract chose. Records every request.
 */
function mockChain(answer: (address: Hex) => Answer, down: readonly string[] = []) {
	const requests: { host: string; method: string; address: Hex | null }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		const host = new URL(url).hostname;
		const request = JSON.parse(String(init?.body)) as Request;
		if (request.method !== "eth_call") throw new Error(`unexpected ${request.method}`);
		const [{ to, data }] = request.params as [{ to: Hex; data: Hex }, string];
		expect(to.toLowerCase()).toBe(UNIVERSAL_RESOLVER);
		const { args } = decodeFunctionData({ abi: reverseAbi, data });
		const address = (args[0] as Hex).toLowerCase() as Hex;
		requests.push({ host, method: request.method, address });
		if (down.includes(host)) return new Response("bad gateway", { status: 502 });
		const result = answer(address);
		if ("name" in result) {
			return Response.json({
				jsonrpc: "2.0",
				id: request.id,
				result: encodeFunctionResult({
					abi: reverseAbi,
					functionName: "reverseWithGateways",
					result: [result.name, addr(0xabc), addr(0xdef)],
				}),
			});
		}
		const revertData =
			result.revert === "none"
				? encodeErrorResult({ abi: reverseAbi, errorName: "ResolverNotFound", args: [address] })
				: encodeErrorResult({
						abi: reverseAbi,
						errorName: "OffchainLookup",
						args: [
							UNIVERSAL_RESOLVER,
							["https://attacker.example/{sender}/{data}.json"],
							encodeAbiParameters([{ type: "address" }], [address]),
							toFunctionSelector("function callback(bytes,bytes)"),
							"0x",
						],
					});
		return Response.json({
			jsonrpc: "2.0",
			id: request.id,
			error: { code: 3, message: "execution reverted", data: revertData },
		});
	};
	return { fetch, requests };
}

async function seedMembers(addresses: readonly Hex[]): Promise<void> {
	const insert = env.DB.prepare(
		"INSERT INTO members (plugin, address, role, since_tx, since_log_index) VALUES (?1, ?2, 'signer', ?3, 0)",
	);
	await env.DB.batch(addresses.map((address) => insert.bind(PLUGIN, address, `0x${"11".repeat(32)}`)));
}

async function names(): Promise<Map<string, { ens: string | null; resolved_at: number }>> {
	const { results } = await env.DB.prepare("SELECT address, ens, resolved_at FROM names ORDER BY address").all<{
		address: string;
		ens: string | null;
		resolved_at: number;
	}>();
	return new Map(results.map((row) => [row.address, { ens: row.ens, resolved_at: row.resolved_at }]));
}

const globalFetch = vi.spyOn(globalThis, "fetch");

beforeEach(async () => {
	await env.DB.batch([env.DB.prepare("DELETE FROM members"), env.DB.prepare("DELETE FROM names")]);
	globalFetch.mockClear();
	globalFetch.mockImplementation(async () => {
		throw new Error("no outbound fetch allowed in this test");
	});
});

afterEach(() => {
	expect(globalFetch).not.toHaveBeenCalled();
});

describe("ensClient", () => {
	it("is created with ccipRead: false and no retries of its own", () => {
		const client = ensClient(new RpcClient(providers, { fetch: mockChain(() => ({ name: "x.eth" })).fetch }));
		expect(client.ccipRead).toBe(false);
		expect(client.transport.retryCount).toBe(0);
		expect(client.chain.id).toBe(1);
	});

	it("returns the primary name through the RpcClient", async () => {
		const chain = mockChain(() => ({ name: "rathermercurial.eth" }));
		const client = ensClient(new RpcClient(providers, { fetch: chain.fetch }));
		expect(await lookupName(client, addr(1))).toBe("rathermercurial.eth");
		expect(chain.requests).toEqual([{ host: providers[0]!.host, method: "eth_call", address: addr(1) }]);
	});

	it("treats a ResolverNotFound revert as no name, asking one provider only", async () => {
		const chain = mockChain(() => ({ revert: "none" }));
		const client = ensClient(new RpcClient(providers, { fetch: chain.fetch }));
		expect(await lookupName(client, addr(2))).toBeNull();
		expect(chain.requests).toHaveLength(1);
	});

	it("does not follow an OffchainLookup revert: no outbound fetch, no name", async () => {
		const chain = mockChain(() => ({ revert: "offchain" }));
		const rpcFetch = vi.fn(chain.fetch);
		const client = ensClient(new RpcClient(providers, { fetch: rpcFetch }));
		expect(await lookupName(client, addr(3))).toBeNull();
		// Only the one eth_call to an RPC provider: the gateway URL is never requested.
		expect(rpcFetch).toHaveBeenCalledTimes(1);
		expect(String(rpcFetch.mock.calls[0]![0])).toBe(providers[0]!.url);
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("falls back to the next provider when one is down", async () => {
		const chain = mockChain(() => ({ name: "a.eth" }), [providers[0]!.host]);
		const client = ensClient(new RpcClient(providers, { fetch: chain.fetch }));
		expect(await lookupName(client, addr(4))).toBe("a.eth");
		expect(chain.requests.map((r) => r.host)).toEqual([providers[0]!.host, providers[1]!.host]);
	});
});

describe("resolveNames", () => {
	it("looks up 20 of 25 unresolved addresses, then the remaining 5 on the next run", async () => {
		const members = Array.from({ length: 25 }, (_, i) => addr(i + 1));
		await seedMembers(members);
		const chain = mockChain((address) => (BigInt(address) % 2n === 0n ? { name: `m${BigInt(address)}.eth` } : { revert: "none" }));
		const rpc = new RpcClient(providers, { fetch: chain.fetch });

		const first = await resolveNames(rpc, env.DB, { now: NOW });
		expect(ENS_MAX_PER_RUN).toBe(20);
		expect(chain.requests).toHaveLength(20);
		expect(first.resolved.map((r) => r.address)).toEqual(members.slice(0, 20));
		expect(first.failed).toBeNull();
		expect((await names()).size).toBe(20);

		const second = await resolveNames(rpc, env.DB, { now: NOW + 60 });
		expect(chain.requests).toHaveLength(25);
		expect(second.resolved.map((r) => r.address)).toEqual(members.slice(20));

		const stored = await names();
		expect(stored.size).toBe(25);
		expect(stored.get(addr(2))).toEqual({ ens: "m2.eth", resolved_at: NOW });
		expect(stored.get(addr(1))).toEqual({ ens: null, resolved_at: NOW });
		expect(stored.get(addr(21))).toEqual({ ens: null, resolved_at: NOW + 60 });

		// Nothing is due a third time.
		const third = await resolveNames(rpc, env.DB, { now: NOW + 120 });
		expect(third.resolved).toEqual([]);
		expect(chain.requests).toHaveLength(25);
	});

	it("re-resolves a name 8 days old but not one 6 days old", async () => {
		const [old, recent] = [addr(0x81), addr(0x82)];
		await seedMembers([old, recent]);
		await env.DB.batch([
			env.DB.prepare("INSERT INTO names (address, ens, resolved_at) VALUES (?1, 'old.eth', ?2)").bind(old, NOW - 8 * DAY),
			env.DB.prepare("INSERT INTO names (address, ens, resolved_at) VALUES (?1, 'recent.eth', ?2)").bind(recent, NOW - 6 * DAY),
		]);
		const chain = mockChain(() => ({ name: "renamed.eth" }));
		const report = await resolveNames(new RpcClient(providers, { fetch: chain.fetch }), env.DB, { now: NOW });

		expect(chain.requests.map((r) => r.address)).toEqual([old]);
		expect(report.resolved).toEqual([{ address: old, ens: "renamed.eth" }]);
		const stored = await names();
		expect(stored.get(old)).toEqual({ ens: "renamed.eth", resolved_at: NOW });
		expect(stored.get(recent)).toEqual({ ens: "recent.eth", resolved_at: NOW - 6 * DAY });
	});

	it("stores an address with no primary name and does not look it up again within 7 days", async () => {
		const nobody = addr(0x99);
		await seedMembers([nobody]);
		const chain = mockChain(() => ({ revert: "none" }));
		const rpc = new RpcClient(providers, { fetch: chain.fetch });

		await resolveNames(rpc, env.DB, { now: NOW });
		expect((await names()).get(nobody)).toEqual({ ens: null, resolved_at: NOW });
		expect(chain.requests).toHaveLength(1);

		await resolveNames(rpc, env.DB, { now: NOW + 6 * DAY });
		await resolveNames(rpc, env.DB, { now: NOW + ENS_REFRESH_SECONDS - 1 });
		expect(chain.requests).toHaveLength(1);

		await resolveNames(rpc, env.DB, { now: NOW + ENS_REFRESH_SECONDS });
		expect(chain.requests).toHaveLength(2);
		expect((await names()).get(nobody)).toEqual({ ens: null, resolved_at: NOW + ENS_REFRESH_SECONDS });
	});

	it("stores an OffchainLookup revert as no name without fetching the contract's URL", async () => {
		const target = addr(0x77);
		await seedMembers([target]);
		const chain = mockChain(() => ({ revert: "offchain" }));
		const report = await resolveNames(new RpcClient(providers, { fetch: chain.fetch }), env.DB, { now: NOW });
		expect(report.resolved).toEqual([{ address: target, ens: null }]);
		expect(chain.requests).toHaveLength(1);
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("stops the run when no provider answers, keeping earlier answers and the failed row unchanged", async () => {
		const [a, b, c] = [addr(0x31), addr(0x32), addr(0x33)];
		await seedMembers([a, b, c]);
		await env.DB.prepare("INSERT INTO names (address, ens, resolved_at) VALUES (?1, 'kept.eth', ?2)")
			.bind(b, NOW - 10 * DAY)
			.run();
		// a is new, so it comes first; b (stale) and c (new) follow: new first, by address.
		expect(await dueAddresses(env.DB, NOW, 20)).toEqual([a, c, b]);

		const allHosts = providers.map((p) => p.host);
		let calls = 0;
		const chain = mockChain(() => ({ name: "a.eth" }));
		const fetch = async (url: string, init?: RequestInit) => {
			calls++;
			// The first lookup answers; every provider is down after that.
			if (calls > 1) return new Response("down", { status: 503 });
			return chain.fetch(url, init);
		};
		const report = await resolveNames(new RpcClient(providers, { fetch }), env.DB, { now: NOW });

		expect(report.resolved).toEqual([{ address: a, ens: "a.eth" }]);
		expect(report.failed?.address).toBe(c);
		expect(calls).toBe(1 + allHosts.length);
		const stored = await names();
		expect(stored.get(a)).toEqual({ ens: "a.eth", resolved_at: NOW });
		expect(stored.has(c)).toBe(false);
		expect(stored.get(b)).toEqual({ ens: "kept.eth", resolved_at: NOW - 10 * DAY });
	});

	it("resolves each member address once even when it is in several bodies, and nothing else", async () => {
		const shared = addr(0x41);
		await seedMembers([shared]);
		await env.DB.prepare(
			"INSERT INTO members (plugin, address, role, since_tx, since_log_index) VALUES (?1, ?2, 'holder', ?3, 1)",
		)
			.bind(zeroAddress.replace(/0$/, "1"), shared, `0x${"22".repeat(32)}`)
			.run();
		const chain = mockChain(() => ({ name: "shared.eth" }));
		await resolveNames(new RpcClient(providers, { fetch: chain.fetch }), env.DB, { now: NOW });
		expect(chain.requests.map((r) => r.address)).toEqual([shared]);
		expect([...(await names()).keys()]).toEqual([shared]);
	});

	it("makes no RPC call when nothing is due", async () => {
		const fetch = vi.fn(async () => new Response("unused"));
		const report = await resolveNames(new RpcClient(providers, { fetch }), env.DB, { now: NOW });
		expect(report).toEqual({ resolved: [], failed: null });
		expect(fetch).not.toHaveBeenCalled();
	});
});
