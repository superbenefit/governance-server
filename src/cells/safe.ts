// Reads a Safe's owners (docs/PLAN.md §4 Cells): getOwners() and
// getThreshold() with eth_call at a finalized block, through viem and the
// RpcClient's provider fallback.

import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type Hex, getAddress, parseAbi } from "viem";
import { readContract } from "viem/actions";
import type { EnsClient } from "../sync/ens";

const safeAbi = parseAbi(["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"]);

export interface Safe {
	/** Lowercase addresses, in the Safe's order. */
	owners: Hex[];
	threshold: number;
}

/** True when the account answered but is not a Safe: it has no code, or no such function. */
function isNotSafe(error: unknown): boolean {
	return error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionZeroDataError || cause instanceof ContractFunctionRevertedError) !== null;
}

/** The Safe at `account` at a block, by default the latest, or null when the account is not one. Throws when no provider answered. */
export async function readSafe(client: EnsClient, account: string, block?: number): Promise<Safe | null> {
	const contract = { address: getAddress(account), abi: safeAbi, blockNumber: block === undefined ? undefined : BigInt(block) } as const;
	try {
		const [owners, threshold] = await Promise.all([
			readContract(client, { ...contract, functionName: "getOwners" }),
			readContract(client, { ...contract, functionName: "getThreshold" }),
		]);
		return { owners: owners.map((owner) => owner.toLowerCase() as Hex), threshold: Number(threshold) };
	} catch (error) {
		if (isNotSafe(error)) return null;
		throw error;
	}
}
