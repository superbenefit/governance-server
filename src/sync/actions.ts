// Proposal action decoding (docs/PLAN.md §6 "actions (decoded with the
// vendored ABIs; raw when unknown)", §4 "Proposal type", §9 step 6).
//
// An action `(to, value, data)` is matched to an ABI by its target address:
// the caller passes the known contracts as a map from address to kind (the
// DAO and the PluginSetupProcessor are fixed; plugins, their tokens and
// condition contracts come from discovery). The selector is then looked up
// in that kind's vendored ABI. One exception: an ERC-20 `transfer` is decoded
// on any target, because the plan's "an ERC-20 transfer" covers every token,
// not only ours. Anything else (unknown target, unknown selector, no
// selector, or calldata that does not decode exactly) is returned raw.
//
// Shape (JSON-ready): { to, value, data, contract, function, args }.
// `to` and `data` are lowercase 0x hex, `value` is a decimal string.
// `contract`, `function` and `args` are all null for a raw action; otherwise
// `args` is an object keyed by parameter name in ABI order, in the same
// encoding as events.args (integers as decimal strings, addresses and bytes
// as lowercase hex, tuples as objects).

import { type AbiFunction, type Hex, decodeFunctionData, encodeFunctionData, toFunctionSelector } from "viem";
import {
	adminAbi,
	daoAbi,
	executeSelectorConditionAbi,
	governanceErc20Abi,
	multisigAbi,
	pluginSetupProcessorAbi,
	tokenVotingAbi,
} from "../../abi";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "./dao";
import { encodeValue } from "./events";

/** The kinds of contract a target address can be known as. */
export type TargetKind = "dao" | "pluginSetupProcessor" | "admin" | "multisig" | "tokenVoting" | "token" | "condition";

/** `contract` of a decoded action: a target kind, or "erc20" for a transfer on any other target. */
export type ActionContract = TargetKind | "erc20";

/** Known targets by lowercase address. */
export type ActionTargets = ReadonlyMap<string, TargetKind>;

/** An action as ProposalCreated carries it; `value` as a decimal string (events.args) or bigint. */
export interface RawAction {
	to: string;
	value: string | bigint;
	data: string;
}

export interface DecodedAction {
	to: Hex;
	value: string;
	data: Hex;
	contract: ActionContract | null;
	function: string | null;
	args: Record<string, unknown> | null;
}

const KIND_ABIS: Record<TargetKind, readonly unknown[]> = {
	dao: daoAbi,
	pluginSetupProcessor: pluginSetupProcessorAbi,
	admin: adminAbi,
	multisig: multisigAbi,
	tokenVoting: tokenVotingAbi,
	token: governanceErc20Abi,
	condition: executeSelectorConditionAbi,
};

function isFunction(item: unknown): item is AbiFunction {
	return typeof item === "object" && item !== null && (item as { type?: unknown }).type === "function";
}

function bySelector(abi: readonly unknown[]): ReadonlyMap<Hex, AbiFunction> {
	const map = new Map<Hex, AbiFunction>();
	for (const item of abi.filter(isFunction)) map.set(toFunctionSelector(item), item);
	return map;
}

/** Each kind's functions by 4-byte selector. */
export const FUNCTIONS_BY_KIND: Readonly<Record<TargetKind, ReadonlyMap<Hex, AbiFunction>>> = Object.fromEntries(
	(Object.keys(KIND_ABIS) as TargetKind[]).map((kind) => [kind, bySelector(KIND_ABIS[kind])]),
) as Record<TargetKind, ReadonlyMap<Hex, AbiFunction>>;

const ERC20_TRANSFER = (() => {
	const fn = governanceErc20Abi.find((item) => item.type === "function" && item.name === "transfer");
	if (!fn) throw new Error("the vendored GovernanceERC20 ABI has no transfer");
	return fn as AbiFunction;
})();

/** transfer(address,uint256), decoded on any target. */
export const ERC20_TRANSFER_SELECTOR: Hex = toFunctionSelector(ERC20_TRANSFER);

/** The targets fixed in code: the DAO and the PluginSetupProcessor. */
export const FIXED_TARGETS: ActionTargets = new Map<string, TargetKind>([
	[DAO_ADDRESS, "dao"],
	[PLUGIN_SETUP_PROCESSOR_ADDRESS, "pluginSetupProcessor"],
]);

/** FIXED_TARGETS plus the given (discovered) targets; addresses are lowercased. */
export function actionTargets(discovered: Iterable<readonly [string, TargetKind]> = []): ActionTargets {
	const map = new Map(FIXED_TARGETS);
	for (const [address, kind] of discovered) map.set(address.toLowerCase(), kind);
	return map;
}

/** Decodes `data` against one function; null unless it decodes and re-encodes to the same bytes. */
function decodeWith(fn: AbiFunction, data: Hex): Record<string, unknown> | null {
	try {
		const { args = [] } = decodeFunctionData({ abi: [fn], data });
		const values = args as readonly unknown[];
		if (encodeFunctionData({ abi: [fn], functionName: fn.name, args: values }).toLowerCase() !== data) return null;
		const out: Record<string, unknown> = {};
		fn.inputs.forEach((input, index) => {
			out[input.name || String(index)] = encodeValue(input, values[index]);
		});
		return out;
	} catch {
		return null;
	}
}

function toValue(value: string | bigint): string {
	try {
		return BigInt(value).toString();
	} catch {
		return String(value);
	}
}

/**
 * Decodes one action. Never throws: anything that cannot be named is
 * returned raw, with `to`, `value` and `data` intact.
 */
export function decodeAction(action: RawAction, targets: ActionTargets = FIXED_TARGETS): DecodedAction {
	const to = action.to.toLowerCase() as Hex;
	const data = action.data.toLowerCase() as Hex;
	const raw: DecodedAction = { to, value: toValue(action.value), data, contract: null, function: null, args: null };
	if (!/^0x([0-9a-f]{2})*$/.test(data) || data.length < 10) return raw;
	const selector = data.slice(0, 10) as Hex;

	const kind = targets.get(to);
	const fn = kind ? FUNCTIONS_BY_KIND[kind].get(selector) : undefined;
	if (kind && fn) {
		const args = decodeWith(fn, data);
		return args ? { ...raw, contract: kind, function: fn.name, args } : raw;
	}
	if (selector === ERC20_TRANSFER_SELECTOR) {
		const args = decodeWith(ERC20_TRANSFER, data);
		return args ? { ...raw, contract: "erc20", function: ERC20_TRANSFER.name, args } : raw;
	}
	return raw;
}

/** Decodes a proposal's actions in order (for proposals.actions). */
export function decodeActions(actions: readonly RawAction[], targets: ActionTargets = FIXED_TARGETS): DecodedAction[] {
	return actions.map((action) => decodeAction(action, targets));
}
