import { env } from "cloudflare:workers";
import { type Hex, decodeFunctionData, encodeFunctionResult, numberToHex, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { governanceErc20Abi, multisigAbi } from "../abi";
import { MULTICALL3_ADDRESS, multicall3Abi, readState, stateCall } from "../src/sync/multicall";
import { BLOCKPI_HOST, MEV_BLOCKER_HOST, POCKET_HOST, PUBLICNODE_HOST, parseRpcUrls } from "../src/sync/providers";
import { RpcClient, RpcError } from "../src/sync/rpc";

// The production RPC_URLS from wrangler.jsonc, in its order.
const providers = parseRpcUrls(env.RPC_URLS);

// sb.dao.eth contracts (test/fixtures/aragon/plugins_details.json, token.json).
const MULTISIG = "0x05e781bda6365d97bf80bf053e39d9490d1e6020" as const;
const TOKEN = "0x55f4a38deb10823ebcd01433df4ed037733c2268" as const;
const SIGNER = "0x00000000000000000000000000000000000000a1" as const;

const F = 26_400_000;

type Sub = { target: Hex; allowFailure: boolean; callData: Hex };
type Answer = { success: boolean; returnData: Hex };
type Request = { method: string; params: unknown[]; id: number };

/** A mock chain: answers each aggregate3 sub-call through `answer` and records every request by host. */
function mockChain(answer: (sub: Sub) => Answer, failures: Record<string, (request: Request) => Response> = {}) {
	const calls: { host: string; method: string; params: unknown[] }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		const host = new URL(url).hostname;
		const request = JSON.parse(String(init?.body)) as Request;
		calls.push({ host, method: request.method, params: request.params });
		const fail = failures[host];
		if (fail) return fail(request);
		const [{ to, data }] = request.params as [{ to: Hex; data: Hex }, Hex];
		expect(to).toBe(MULTICALL3_ADDRESS);
		const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
		expect(functionName).toBe("aggregate3");
		const subs = args[0] as readonly Sub[];
		const result = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: subs.map(answer) });
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	};
	return { fetch, calls };
}

const selector = (name: string, abi: typeof multisigAbi | typeof governanceErc20Abi) =>
	toFunctionSelector(abi.find((item) => item.type === "function" && item.name === name)! as never);

/** Answers addresslistLength = 5, isListed = true, totalSupply = 10^24, and reverts execute. */
function honest(sub: Sub): Answer {
	const sel = sub.callData.slice(0, 10);
	if (sel === selector("addresslistLength", multisigAbi)) {
		return { success: true, returnData: encodeFunctionResult({ abi: multisigAbi, functionName: "addresslistLength", result: 5n }) };
	}
	if (sel === selector("isListed", multisigAbi)) {
		return { success: true, returnData: encodeFunctionResult({ abi: multisigAbi, functionName: "isListed", result: true }) };
	}
	if (sel === selector("totalSupply", governanceErc20Abi)) {
		return {
			success: true,
			returnData: encodeFunctionResult({ abi: governanceErc20Abi, functionName: "totalSupply", result: 10n ** 24n }),
		};
	}
	// Anything else (the execute simulation) reverts with the Error(string) selector.
	return { success: false, returnData: "0x08C379A0" };
}

const threeCalls = [
	stateCall({ address: MULTISIG, abi: multisigAbi, functionName: "addresslistLength", schema: z.bigint() }),
	stateCall({ address: MULTISIG, abi: multisigAbi, functionName: "isListed", args: [SIGNER], schema: z.boolean() }),
	stateCall({ address: TOKEN, abi: governanceErc20Abi, functionName: "totalSupply", schema: z.bigint().nonnegative() }),
] as const;

const unavailable = (message: string, code = -32000) => (request: Request) =>
	Response.json({ jsonrpc: "2.0", id: request.id, error: { code, message } });

describe("readState", () => {
	it("sends three calls as exactly one eth_call to Multicall3 at block F", async () => {
		const chain = mockChain(honest);
		const client = new RpcClient(providers, { fetch: chain.fetch });
		const results = await readState(client, F, threeCalls);

		expect(chain.calls).toHaveLength(1);
		const [call] = chain.calls;
		expect(call!.host).toBe(PUBLICNODE_HOST);
		expect(call!.method).toBe("eth_call");
		const [request, block] = call!.params as [{ to: Hex; data: Hex }, Hex];
		expect(request.to).toBe(MULTICALL3_ADDRESS);
		expect(block).toBe(numberToHex(F));

		const subs = decodeFunctionData({ abi: multicall3Abi, data: request.data }).args[0];
		expect(subs.map((sub) => [sub.target.toLowerCase(), sub.allowFailure])).toEqual([
			[MULTISIG, true],
			[MULTISIG, true],
			[TOKEN, true],
		]);

		expect(results).toEqual([
			{ status: "success", result: 5n },
			{ status: "success", result: true },
			{ status: "success", result: 10n ** 24n },
		]);
	});

	it("makes no RPC call for an empty list", async () => {
		const chain = mockChain(honest);
		const client = new RpcClient(providers, { fetch: chain.fetch });
		expect(await readState(client, F, [])).toEqual([]);
		expect(chain.calls).toHaveLength(0);
	});

	it("sends the same batch to Pocket when PublicNode reports state unavailable", async () => {
		const chain = mockChain(honest, { [PUBLICNODE_HOST]: unavailable("missing trie node abc (path ) state is not available") });
		const client = new RpcClient(providers, { fetch: chain.fetch });
		const results = await readState(client, F, threeCalls);

		expect(chain.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST]);
		expect(chain.calls[1]!.params).toEqual(chain.calls[0]!.params);
		expect(results[2]).toEqual({ status: "success", result: 10n ** 24n });
	});

	it("then sends it to MEV Blocker when Pocket fails too, and never to BlockPI", async () => {
		const chain = mockChain(honest, {
			[PUBLICNODE_HOST]: unavailable("header not found"),
			[POCKET_HOST]: (request) => Response.json({ jsonrpc: "2.0", id: request.id, result: null }),
		});
		const client = new RpcClient(providers, { fetch: chain.fetch });
		const results = await readState(client, F, threeCalls);

		expect(chain.calls.map((c) => c.host)).toEqual([PUBLICNODE_HOST, POCKET_HOST, MEV_BLOCKER_HOST]);
		expect(chain.calls[2]!.params).toEqual(chain.calls[0]!.params);
		expect(results[0]).toEqual({ status: "success", result: 5n });

		const all = mockChain(honest, {
			[PUBLICNODE_HOST]: unavailable("header not found"),
			[POCKET_HOST]: unavailable("missing trie node"),
			[MEV_BLOCKER_HOST]: unavailable("missing trie node"),
		});
		const error = await readState(new RpcClient(providers, { fetch: all.fetch }), F, threeCalls).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RpcError);
		expect((error as RpcError).kind).toBe("unavailable");
		expect((error as RpcError).attempts.map((a) => a.provider)).toEqual([PUBLICNODE_HOST, POCKET_HOST, MEV_BLOCKER_HOST]);
		expect(all.calls.map((c) => c.host)).not.toContain(BLOCKPI_HOST);
	});

	it("marks only the reverting sub-call as reverted and returns the others", async () => {
		const chain = mockChain(honest);
		const client = new RpcClient(providers, { fetch: chain.fetch });
		const results = await readState(client, F, [
			threeCalls[0],
			stateCall({ address: MULTISIG, abi: multisigAbi, functionName: "execute", args: [7n], schema: z.undefined() }),
			threeCalls[2],
		]);

		expect(chain.calls).toHaveLength(1);
		expect(results).toEqual([
			{ status: "success", result: 5n },
			{ status: "reverted", returnData: "0x08c379a0" },
			{ status: "success", result: 10n ** 24n },
		]);
	});

	it("validates every decoded result with its schema and rejects the provider's answer on a failure", async () => {
		const chain = mockChain(honest);
		const client = new RpcClient(providers, { fetch: chain.fetch });
		const strict = [
			threeCalls[0],
			stateCall({ address: TOKEN, abi: governanceErc20Abi, functionName: "totalSupply", schema: z.bigint().max(1n) }),
		] as const;
		const error = await readState(client, F, strict).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(RpcError);
		const attempts = (error as RpcError).attempts;
		expect(attempts.map((a) => a.provider)).toEqual([PUBLICNODE_HOST, POCKET_HOST, MEV_BLOCKER_HOST]);
		for (const attempt of attempts) {
			expect(attempt.kind).toBe("invalid");
			expect(attempt.message).toContain("call 1 (totalSupply) failed validation");
		}
	});

	it("rejects a successful sub-call whose data does not decode, and a result count that does not match", async () => {
		const empty = mockChain(() => ({ success: true, returnData: "0x" }));
		const error = await readState(new RpcClient(providers, { fetch: empty.fetch }), F, threeCalls).catch((e: unknown) => e);
		expect((error as RpcError).attempts[0]!.message).toContain("call 0 (addresslistLength) does not decode");

		const short: Record<string, (request: Request) => Response> = {};
		for (const p of providers) {
			short[p.host] = (request) =>
				Response.json({
					jsonrpc: "2.0",
					id: request.id,
					result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: [] }),
				});
		}
		const chain = mockChain(honest, short);
		const failure = await readState(new RpcClient(providers, { fetch: chain.fetch }), F, threeCalls).catch((e: unknown) => e);
		expect((failure as RpcError).attempts[0]!.message).toContain("aggregate3 returned 0 results for 3 calls");
	});
});
