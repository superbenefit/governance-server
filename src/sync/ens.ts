// ENS primary names for the addresses of members, cells and cells' members, and
// whether each address is a Safe (docs/PLAN.md §4 Sync step 6 and Cells, §5
// `names`).
//
// Names are read with viem's `getEnsName`, which calls the ENS Universal
// Resolver with `eth_call`. Every request goes through the RpcClient (the
// providers in RPC_URLS order, with its timeout and size cap). The viem
// client is created with `ccipRead: false`: a resolver that answers with an
// `OffchainLookup` revert would otherwise make the Worker fetch a URL the
// contract chose. Such a revert, like any other revert, counts as "no
// primary name".
//
// Each run looks up at most ENS_MAX_PER_RUN addresses, and the first load
// (src/first-load.ts) every address that is due: addresses with no
// `names` row first (in address order), then those not yet checked for a Safe,
// then those whose row is at least ENS_REFRESH_SECONDS old (oldest first).
// Every lookup that answers is stored, including "no name" (`ens` NULL), with
// `resolved_at` set, so it is not looked up again for 7 days. A lookup that
// fails without an answer (no provider reachable) stops the run and leaves that
// address's row as it was.

import { BaseError, ContractFunctionRevertedError, type Hex, createPublicClient, custom } from "viem";
import { mainnet } from "viem/chains";
import { getEnsName, getEnsText, normalize } from "viem/ens";
import { z } from "zod";
import { type Safe, readSafe } from "../cells/safe";
import { errorMessage } from "./fetch";
import { RpcError, type RpcClient } from "./rpc";

/** A name is looked up again once its row is this old (7 days). */
export const ENS_REFRESH_SECONDS = 7 * 24 * 60 * 60;
/** Most lookups made in one run. */
export const ENS_MAX_PER_RUN = 20;
/** As a run's limit: every address that is due. SQLite takes a negative LIMIT as none. */
export const ENS_ALL_DUE = -1;

/** A JSON-RPC error that is a contract revert: a deterministic answer, not a provider failure. */
export function isRevert(error: RpcError): boolean {
	if (error.kind !== "rpc") return false;
	return error.code === 3 || /revert/i.test(error.message);
}

/**
 * A viem public client for mainnet whose every request goes through `rpc`,
 * with CCIP-read switched off and no retries of its own (the RpcClient
 * already falls back across providers). A revert is final: it is not asked
 * of the other providers, and it reaches viem with its revert data so viem
 * can decode it.
 */
export function ensClient(rpc: RpcClient) {
	return createPublicClient({
		chain: mainnet,
		ccipRead: false,
		transport: custom(
			{
				async request({ method, params }: { method: string; params?: unknown }) {
					const list = Array.isArray(params) ? params : params === undefined ? [] : [params];
					try {
						return await rpc.call(method, list, z.unknown(), { final: isRevert });
					} catch (error) {
						if (error instanceof RpcError && error.kind === "rpc") {
							// The shape viem's request layer maps to its RPC errors.
							throw { code: error.code, message: error.message, data: error.data };
						}
						throw error;
					}
				},
			},
			{ retryCount: 0 },
		),
	});
}

export type EnsClient = ReturnType<typeof ensClient>;

/** One answered lookup: the primary name, or null when the address has none, and the Safe at the address, or null when it is not one. */
export interface ResolvedName {
	address: Hex;
	ens: string | null;
	safe: Safe | null;
}

export interface NamesReport {
	/** Every lookup that answered, in lookup order (stored). */
	resolved: ResolvedName[];
	/** The lookup that failed without an answer and stopped the run, if any (not stored). */
	failed: { address: Hex; error: string } | null;
}

export interface ResolveNamesOptions {
	/** Unix seconds; defaults to the clock. */
	now?: number;
	/** Most lookups in this run; defaults to ENS_MAX_PER_RUN. ENS_ALL_DUE looks up every address that is due. */
	limit?: number;
}

/**
 * The addresses due for a lookup at `now`, at most `limit` (ENS_ALL_DUE for all): those
 * with no `names` row first, in address order, then those not yet checked for
 * a Safe, then those resolved at least ENS_REFRESH_SECONDS ago, oldest first.
 */
export async function dueAddresses(db: D1Database, now: number, limit: number): Promise<Hex[]> {
	const { results } = await db
		.prepare(
			`SELECT m.address AS address
			FROM (SELECT address FROM members UNION SELECT account FROM cells UNION SELECT address FROM cell_members) AS m
			LEFT JOIN names AS n ON n.address = m.address
			WHERE n.address IS NULL OR n.safe_owners IS NULL OR n.resolved_at <= ?1
			ORDER BY n.address IS NOT NULL, n.safe_owners IS NOT NULL, n.resolved_at, m.address
			LIMIT ?2`,
		)
		.bind(now - ENS_REFRESH_SECONDS, limit)
		.all<{ address: Hex }>();
	return results.map((row) => row.address);
}

/** True when viem's error is a contract revert (including an OffchainLookup that CCIP-read was not allowed to follow). */
function isContractRevert(error: unknown): boolean {
	return error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError;
}

/** Looks up one address's primary name: the name, null for none, or throws when no provider answered. */
export async function lookupName(client: EnsClient, address: Hex): Promise<string | null> {
	try {
		const name = await getEnsName(client, { address });
		return name === null || name === "" ? null : name;
	} catch (error) {
		if (isContractRevert(error)) return null;
		throw error;
	}
}

/** A text record of an ENS name: its value, null when it is not set, or throws when no provider answered. */
export async function lookupText(client: EnsClient, name: string, key: string): Promise<string | null> {
	try {
		const value = await getEnsText(client, { name: normalize(name), key });
		return value === null || value === "" ? null : value;
	} catch (error) {
		if (isContractRevert(error)) return null;
		throw error;
	}
}

/**
 * Resolves the due addresses (§4 Sync step 6) and stores each answer
 * in `names` with `resolved_at = now`, in one batch. Throws only for a D1
 * error.
 */
export async function resolveNames(rpc: RpcClient, db: D1Database, options: ResolveNamesOptions = {}): Promise<NamesReport> {
	const now = options.now ?? Math.floor(Date.now() / 1000);
	const due = await dueAddresses(db, now, options.limit ?? ENS_MAX_PER_RUN);
	const report: NamesReport = { resolved: [], failed: null };
	if (due.length === 0) return report;

	const client = ensClient(rpc);
	for (const address of due) {
		try {
			report.resolved.push({ address, ens: await lookupName(client, address), safe: await readSafe(client, address) });
		} catch (error) {
			// viem's message also holds the whole call; its details are the provider's answer.
			report.failed = { address, error: (error instanceof BaseError && error.details) || errorMessage(error) };
			break;
		}
	}
	if (report.resolved.length > 0) {
		const upsert = db.prepare(
			`INSERT INTO names (address, ens, safe_owners, safe_threshold, resolved_at) VALUES (?1, ?2, ?3, ?4, ?5)
			ON CONFLICT(address) DO UPDATE SET ens = excluded.ens, safe_owners = excluded.safe_owners,
				safe_threshold = excluded.safe_threshold, resolved_at = excluded.resolved_at`,
		);
		await db.batch(report.resolved.map((row) => upsert.bind(row.address, row.ens, row.safe?.owners.length ?? 0, row.safe?.threshold ?? null, now)));
	}
	return report;
}
