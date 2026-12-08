// State reads at the pinned block (docs/PLAN.md §4 Sync step 6, §4 Providers
// "Pin and state reads").
//
// A list of contract reads is sent as one Multicall3 `aggregate3` call,
// made with `eth_call` at block `F`. Each sub-call is sent with
// `allowFailure: true`, so a reverting call is reported as reverted and does
// not fail the batch. A sub-call that succeeds keeps its state changes for
// the sub-calls after it, so a call that writes state (the `execute`
// simulation) must be sent in a readState of its own (status.ts). An empty
// list makes no RPC call.
//
// Providers: PublicNode first, then the archive providers in RPC_URLS order
// (Pocket, then MEV Blocker). `F` sits close to PublicNode's state window,
// so its "state unavailable" errors are expected; any failed attempt (a
// JSON-RPC error such as "missing trie node" or "header not found", a null
// result, a timeout, an HTTP error or an invalid response) moves the same
// batch to the next provider, as §8 "One RPC down" requires.
//
// Every successful sub-call is decoded against its ABI and then validated by
// the call's Zod schema before it is returned. A result that fails either
// check makes that provider's whole response invalid.

import {
	type Abi,
	type EncodeFunctionDataParameters,
	type Hex,
	decodeFunctionResult,
	encodeFunctionData,
	numberToHex,
} from "viem";
import { z } from "zod";
import { PUBLICNODE_HOST, type Provider } from "./providers";
import type { RpcClient } from "./rpc";

/** The canonical Multicall3 deployment (mainnet block 14,353,601, long before the DAO). */
export const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11" as const;

/** The one Multicall3 function used. */
export const multicall3Abi = [
	{
		type: "function",
		name: "aggregate3",
		stateMutability: "payable",
		inputs: [
			{
				name: "calls",
				type: "tuple[]",
				components: [
					{ name: "target", type: "address" },
					{ name: "allowFailure", type: "bool" },
					{ name: "callData", type: "bytes" },
				],
			},
		],
		outputs: [
			{
				name: "returnData",
				type: "tuple[]",
				components: [
					{ name: "success", type: "bool" },
					{ name: "returnData", type: "bytes" },
				],
			},
		],
	},
] as const;

/** One contract read: the function to call and the schema its decoded result must pass. */
export interface StateCall<S extends z.ZodType = z.ZodType> {
	address: Hex;
	abi: Abi;
	functionName: string;
	args?: readonly unknown[];
	/** Applied to viem's decoded result (a single output unwrapped, several as an array). */
	schema: S;
}

export type StateResult<T> =
	| { status: "success"; result: T }
	/** The sub-call reverted; `returnData` is the raw revert data, lowercase hex. */
	| { status: "reverted"; returnData: Hex };

export type StateResults<C extends readonly StateCall[]> = {
	-readonly [K in keyof C]: StateResult<z.output<C[K]["schema"]>>;
};

/** Builds a typed call; the helper only exists to infer the schema's output type. */
export function stateCall<S extends z.ZodType>(call: StateCall<S>): StateCall<S> {
	return call;
}

/**
 * Providers for state reads, in order: PublicNode first, then every
 * archive provider (no state window) in RPC_URLS order. Providers with a
 * limited state window other than PublicNode (BlockPI) are not used.
 */
export function isStateProvider(provider: Provider): boolean {
	return provider.host === PUBLICNODE_HOST || provider.capabilities.stateHistoryBlocks === null;
}

const hexData = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "hex data");

/** The Zod schema for the `eth_call` result: decodes aggregate3 and validates every sub-result. */
function aggregate3Result(calls: readonly StateCall[]) {
	return hexData.transform((data, ctx): StateResult<unknown>[] | typeof z.NEVER => {
		let decoded: readonly { success: boolean; returnData: Hex }[];
		try {
			decoded = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: data as Hex });
		} catch (error) {
			ctx.addIssue({ code: "custom", message: `aggregate3 result does not decode: ${String(error)}` });
			return z.NEVER;
		}
		if (decoded.length !== calls.length) {
			ctx.addIssue({ code: "custom", message: `aggregate3 returned ${decoded.length} results for ${calls.length} calls` });
			return z.NEVER;
		}
		const results: StateResult<unknown>[] = [];
		for (const [index, call] of calls.entries()) {
			const { success, returnData } = decoded[index]!;
			const raw = returnData.toLowerCase() as Hex;
			if (!success) {
				results.push({ status: "reverted", returnData: raw });
				continue;
			}
			const label = `call ${index} (${call.functionName})`;
			let value: unknown;
			try {
				value = decodeFunctionResult({ abi: call.abi, functionName: call.functionName, data: raw } as Parameters<
					typeof decodeFunctionResult
				>[0]);
			} catch (error) {
				ctx.addIssue({ code: "custom", message: `${label} does not decode: ${String(error)}` });
				return z.NEVER;
			}
			const parsed = call.schema.safeParse(value);
			if (!parsed.success) {
				ctx.addIssue({ code: "custom", message: `${label} failed validation: ${parsed.error.message}` });
				return z.NEVER;
			}
			results.push({ status: "success", result: parsed.data });
		}
		return results;
	});
}

/** Encodes the calls as one `aggregate3` calldata, every call with allowFailure. */
export function encodeAggregate3(calls: readonly StateCall[]): Hex {
	return encodeFunctionData({
		abi: multicall3Abi,
		functionName: "aggregate3",
		args: [
			calls.map((call) => ({
				target: call.address,
				allowFailure: true,
				callData: encodeFunctionData({
					abi: call.abi,
					functionName: call.functionName,
					args: call.args ?? [],
				} as EncodeFunctionDataParameters),
			})),
		],
	});
}

/**
 * Reads every call at `block` in one Multicall3 `eth_call`, results in call
 * order. An empty list returns `[]` without any RPC call. Throws the
 * client's aggregate RpcError (kind "unavailable") when no state provider
 * answers with a valid result.
 */
export async function readState<const C extends readonly StateCall[]>(
	client: RpcClient,
	block: number,
	calls: C,
): Promise<StateResults<C>> {
	if (calls.length === 0) return [] as unknown as StateResults<C>;
	const request = { to: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) };
	const results = await client.call("eth_call", [request, numberToHex(block)], aggregate3Result(calls), {
		capable: isStateProvider,
		prefer: (provider) => provider.host === PUBLICNODE_HOST,
	});
	return results as StateResults<C>;
}
