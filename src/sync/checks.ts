// On-chain membership and totals checks (docs/PLAN.md §4 Sync steps 5–6
// "Checks", §5 `sync_state.checks_pending`, §8 "A totals or membership check
// fails").
//
// A rebuild sets `sync_state.checks_pending` (apply.ts rebuildStatements, in
// the rebuild's own batch). Whenever it is set and the cursor has reached the
// pinned block `F`, the run's Multicall3 batch at `F` also carries:
//
// - per supported Multisig plugin: `isListed(m)` for every derived signer and
//   one `addresslistLength()`, compared with the number of derived signers;
// - per supported TokenVoting plugin, on its token: `getVotes(h)` for every
//   derived holder, compared with the member's `weight`, and one
//   `totalSupply()`;
// - per supported Admin plugin: the DAO's `hasPermission` for every derived
//   admin.
//
// Any mismatch or reverted check sets `last_error` (naming every failed
// check) and leaves `checks_pending` set, so the next run checks again.
// When all checks pass, both are cleared.
//
// Choices the plan leaves open:
// - `totalSupply()` is compared with the sum of the derived `balance` of the
//   plugin's holders. Every non-zero balance is a member and the zero
//   address never is, so with complete Transfer events the two are equal.
// - The admin check is `hasPermission(_where = the Admin plugin, _who = the
//   admin, _permissionId = EXECUTE_PROPOSAL_PERMISSION_ID, _data = 0x)` on
//   the DAO, the permission the admin role is derived from.
// - Only plugins of a supported build are checked (an unsupported build has
//   no ABI we can trust), like the proposal reads in status.ts. A plugin
//   whose members are all gone is still checked for its length and supply.
// - The cursor has reached `F` when `cursor_block >= F`.

import type { Hex } from "viem";
import { z } from "zod";
import { daoAbi, governanceErc20Abi, multisigAbi } from "../../abi";
import { DAO_ADDRESS, EXECUTE_PROPOSAL_PERMISSION_ID } from "./dao";
import { SUPPORTED_BUILDS } from "./discovery";
import { type StateCall, type StateResult, readState, stateCall } from "./multicall";
import type { ProposalReadRow } from "./proposals";
import type { Pin, RpcClient } from "./rpc";
import { planReads, readRows, readStatements, readTargets, loadReadCandidates, simulateExecutions } from "./status";

export type CheckedKind = "admin" | "multisig" | "tokenVoting";

/** A derived member as the checks need it. */
export interface CheckMember {
	address: Hex;
	/** Decimal string; holders only. */
	weight: string | null;
	/** Decimal string; holders only. */
	balance: string | null;
}

/** One supported plugin with its derived members. */
export interface CheckTarget {
	plugin: Hex;
	kind: CheckedKind;
	/** The token-voting plugin's token; null for other kinds (or a missing helper). */
	token: Hex | null;
	members: CheckMember[];
}

export type CheckFunction = "isListed" | "addresslistLength" | "getVotes" | "totalSupply" | "hasPermission";

/** One queued check: the call at the same index in CheckPlan.calls and the value it must return. */
export interface PlannedCheck {
	plugin: Hex;
	functionName: CheckFunction;
	/** The contract called. */
	contract: Hex;
	/** The member the call is about, or null for a total. */
	account: Hex | null;
	expected: bigint | boolean;
}

export interface CheckPlan {
	calls: StateCall[];
	checks: PlannedCheck[];
}

export interface CheckOutcome {
	/** One message per failed check, in call order; empty when all passed. */
	failures: string[];
	/** The `last_error` written: null when all passed. */
	error: string | null;
}

const CHECKED_KINDS: readonly string[] = ["admin", "multisig", "tokenVoting"];
const TOKEN_HELPER = SUPPORTED_BUILDS.find((b) => b.kind === "tokenVoting" && b.tokenHelper !== null)?.tokenHelper ?? null;

/** The supported Admin, Multisig and TokenVoting plugins with their current `members` rows, in plugin then address order. */
export async function loadCheckTargets(db: D1Database): Promise<CheckTarget[]> {
	const [plugins, members] = await Promise.all([
		db
			.prepare("SELECT address, kind, helpers FROM plugins WHERE supported = 1 AND kind IN ('admin', 'multisig', 'tokenVoting') ORDER BY address")
			.all<{ address: string; kind: string; helpers: string }>(),
		db.prepare("SELECT plugin, address, weight, balance FROM members ORDER BY plugin, address").all<{ plugin: string; address: string; weight: string | null; balance: string | null }>(),
	]);
	const targets: CheckTarget[] = [];
	for (const p of plugins.results) {
		if (!CHECKED_KINDS.includes(p.kind)) continue;
		const helpers = JSON.parse(p.helpers) as string[];
		const token = p.kind === "tokenVoting" && TOKEN_HELPER !== null ? (helpers[TOKEN_HELPER]?.toLowerCase() as Hex | undefined) ?? null : null;
		const plugin = p.address.toLowerCase() as Hex;
		const own = members.results
			.filter((m) => m.plugin.toLowerCase() === plugin)
			.map((m) => ({ address: m.address.toLowerCase() as Hex, weight: m.weight, balance: m.balance }));
		targets.push({ plugin, kind: p.kind as CheckedKind, token, members: own });
	}
	return targets;
}

/** Builds the check calls for the targets (pure). */
export function planChecks(targets: readonly CheckTarget[]): CheckPlan {
	const calls: StateCall[] = [];
	const checks: PlannedCheck[] = [];
	const push = (call: StateCall, check: PlannedCheck) => {
		calls.push(call);
		checks.push(check);
	};
	for (const t of targets) {
		if (t.kind === "multisig") {
			for (const m of t.members) {
				push(stateCall({ address: t.plugin, abi: multisigAbi, functionName: "isListed", args: [m.address], schema: z.boolean() }), {
					plugin: t.plugin,
					functionName: "isListed",
					contract: t.plugin,
					account: m.address,
					expected: true,
				});
			}
			push(stateCall({ address: t.plugin, abi: multisigAbi, functionName: "addresslistLength", schema: z.bigint() }), {
				plugin: t.plugin,
				functionName: "addresslistLength",
				contract: t.plugin,
				account: null,
				expected: BigInt(t.members.length),
			});
		} else if (t.kind === "tokenVoting") {
			if (t.token === null) continue;
			let supply = 0n;
			for (const m of t.members) {
				supply += BigInt(m.balance ?? "0");
				push(stateCall({ address: t.token, abi: governanceErc20Abi, functionName: "getVotes", args: [m.address], schema: z.bigint() }), {
					plugin: t.plugin,
					functionName: "getVotes",
					contract: t.token,
					account: m.address,
					expected: BigInt(m.weight ?? "0"),
				});
			}
			push(stateCall({ address: t.token, abi: governanceErc20Abi, functionName: "totalSupply", schema: z.bigint() }), {
				plugin: t.plugin,
				functionName: "totalSupply",
				contract: t.token,
				account: null,
				expected: supply,
			});
		} else {
			for (const m of t.members) {
				push(
					stateCall({
						address: DAO_ADDRESS,
						abi: daoAbi,
						functionName: "hasPermission",
						args: [t.plugin, m.address, EXECUTE_PROPOSAL_PERMISSION_ID, "0x"],
						schema: z.boolean(),
					}),
					{ plugin: t.plugin, functionName: "hasPermission", contract: DAO_ADDRESS, account: m.address, expected: true },
				);
			}
		}
	}
	return { calls, checks };
}

/** The `sync_state` fields that decide whether checks run. */
export interface CheckState {
	cursor_block: number | null;
	checks_pending: number;
}

/** Checks run when a rebuild left them pending and the cursor has reached `F`. */
export function checksDue(state: CheckState, pin: Pick<Pin, "number">): boolean {
	return state.checks_pending === 1 && state.cursor_block !== null && state.cursor_block >= pin.number;
}

/**
 * The checks to queue in this run's batch at `pin`: null unless checksDue,
 * otherwise planChecks over the current `plugins` and `members` rows
 * (including any this run's rebuild just wrote). A due plan can be empty
 * (no supported plugin); it then passes without a call.
 */
export async function pendingChecks(db: D1Database, pin: Pick<Pin, "number">, cursor?: number | null): Promise<CheckPlan | null> {
	const stored = await db.prepare("SELECT cursor_block, checks_pending FROM sync_state").first<CheckState>();
	if (!stored) return null;
	// A cursor the caller has reached but not written yet (sync.ts defers the cursor of chunks with no events).
	const state = cursor == null || (stored.cursor_block !== null && stored.cursor_block >= cursor) ? stored : { ...stored, cursor_block: cursor };
	if (!checksDue(state, pin)) return null;
	return planChecks(await loadCheckTargets(db));
}

const show = (value: bigint | boolean) => String(value);

/** How a check failure's `last_error` starts; sync.ts keeps such an error until the checks run again. */
export const CHECK_FAILURE_PREFIX = "checks failed: ";

/** Compares each check's result with its expected value; `results` are the plan's calls' results, in order. */
export function checkOutcome(plan: CheckPlan, results: readonly StateResult<unknown>[]): CheckOutcome {
	const failures: string[] = [];
	plan.checks.forEach((check, i) => {
		const result = results[i];
		const call = `${check.functionName}(${check.account ?? ""}) on ${check.contract}`;
		if (result?.status !== "success") {
			failures.push(`${call} reverted`);
			return;
		}
		const actual = result.result as bigint | boolean;
		if (actual !== check.expected) failures.push(`${call} returned ${show(actual)}, derived ${show(check.expected)}`);
	});
	return { failures, error: failures.length === 0 ? null : `${CHECK_FAILURE_PREFIX}${failures.join("; ")}` };
}

/** Records the outcome: a failure sets `last_error` and keeps `checks_pending`; a pass clears both. */
export function checkStatements(db: D1Database, outcome: CheckOutcome): D1PreparedStatement[] {
	if (outcome.error !== null) return [db.prepare("UPDATE sync_state SET last_error = ?, checks_pending = 1").bind(outcome.error)];
	return [db.prepare("UPDATE sync_state SET last_error = NULL, checks_pending = 0")];
}

export interface PinReads {
	reads: ProposalReadRow[];
	/** Null when no checks were due. */
	checks: CheckOutcome | null;
}

/**
 * §4 step 6 in one Multicall3 batch at `pin`: the open proposals' getters
 * (status.ts) followed by the pending checks. Each ACCEPTED proposal's
 * execute is then simulated in its own call. The proposal reads and the
 * check outcome are written in one D1 batch. Makes no RPC call when there is
 * nothing to read. Throws readState's aggregate RpcError when no state
 * provider answers, writing nothing. Skipping reads while backfilling is the
 * caller's (#15). `cursor` is the cursor the caller has reached when it has
 * not written it to `sync_state` yet; checks are due by the later of the two.
 */
export async function readAtPin(client: RpcClient, db: D1Database, pin: Pin, cursor?: number | null): Promise<PinReads> {
	const proposals = planReads(readTargets(await loadReadCandidates(db)));
	const checks = await pendingChecks(db, pin, cursor);
	const calls = [...proposals.calls, ...(checks?.calls ?? [])];
	if (calls.length === 0 && checks === null) return { reads: [], checks: null };
	const results = (await readState(client, pin.number, calls)) as StateResult<unknown>[];
	const reads = await simulateExecutions(client, readRows(proposals, results.slice(0, proposals.calls.length), pin), pin);
	const outcome = checks === null ? null : checkOutcome(checks, results.slice(proposals.calls.length));
	const statements = [...readStatements(db, reads), ...(outcome ? checkStatements(db, outcome) : [])];
	if (statements.length > 0) await db.batch(statements);
	return { reads, checks: outcome };
}
