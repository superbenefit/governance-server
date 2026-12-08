// Proposal status, settled state and executability (docs/PLAN.md §4 "Proposal
// status", §4 Sync step 6, §5 `proposal_reads`).
//
// After the rebuild, every open Multisig and TokenVoting proposal is read at
// the pinned block `F` in the run's one Multicall3 batch: `getProposal` and
// `hasSucceeded`, plus a simulated `execute(id)` for a TokenVoting proposal
// that may be ACCEPTED. The §4 table turns the getters into a status:
//
// - Admin: always EXECUTED, with no getter (the rebuild sets it, see
//   proposals.ts); never read.
// - Multisig: executed → EXECUTED; t(F) < startDate → PENDING;
//   t(F) ≤ endDate → EXECUTABLE when approvals ≥ minApprovals, else ACTIVE;
//   after endDate → EXPIRED. `hasSucceeded` is read but never used.
// - TokenVoting: executed → EXECUTED; t(F) < startDate → PENDING;
//   t(F) < endDate → ACTIVE; otherwise hasSucceeded → ACCEPTED, else REJECTED.
//
// `canExecute` is never called. Settled proposals (Multisig EXECUTED or
// EXPIRED, TokenVoting EXECUTED or REJECTED) are never read again: their last
// read stays in `proposal_reads`, which the rebuild never writes.
//
// Choices the plan leaves open:
// - `executable` is 1 or 0 only for ACCEPTED (0 when the simulated execute
//   reverts) and NULL for every other status.
// - The `execute` simulation is queued, in the same batch, for each open
//   TokenVoting proposal whose event endDate has passed at t(F) (the only ones
//   that can be ACCEPTED), and is ignored unless the getters give ACCEPTED.
// - `tally` is JSON with decimal strings: {"approvals","minApprovals"} for
//   Multisig and {"abstain","yes","no"} for TokenVoting.
// - Only plugins of a supported build are read (an unsupported build has no
//   ABI we can trust). A proposal whose getProposal (or, for TokenVoting,
//   needed hasSucceeded) reverts keeps its previous read.
// - Each read is written to `proposal_reads` and copied to the same row of
//   `proposals`, in one batch, so the API sees it without a rebuild.

import type { Hex } from "viem";
import { z } from "zod";
import { multisigAbi, tokenVotingAbi } from "../../abi";
import { type StateCall, type StateResult, readState, stateCall } from "./multicall";
import type { ProposalReadRow } from "./proposals";
import type { Pin, RpcClient } from "./rpc";

/** gov-ui-kit's ProposalStatus names used by §4. */
export type ProposalStatus = "PENDING" | "ACTIVE" | "EXECUTABLE" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "EXECUTED";

/** An Admin proposal executes in the transaction that creates it. */
export const ADMIN_STATUS = "EXECUTED" satisfies ProposalStatus;

/** Statuses that are re-read every run. */
export const OPEN_STATUSES: readonly ProposalStatus[] = ["PENDING", "ACTIVE", "EXECUTABLE", "ACCEPTED"];

export type ReadKind = "multisig" | "tokenVoting";

/** Statuses after which a proposal of each plugin kind is never read again. */
export const SETTLED_STATUSES: Readonly<Record<"admin" | ReadKind, readonly ProposalStatus[]>> = {
	admin: ["EXECUTED"],
	multisig: ["EXECUTED", "EXPIRED"],
	tokenVoting: ["EXECUTED", "REJECTED"],
};

/** Whether a stored status is final for the plugin kind. */
export function isSettled(kind: string, status: string | null): boolean {
	if (kind === "admin") return true;
	if (status === null || (kind !== "multisig" && kind !== "tokenVoting")) return false;
	return (SETTLED_STATUSES[kind] as readonly string[]).includes(status);
}

/** The getProposal fields the Multisig status needs. */
export interface MultisigProposal {
	executed: boolean;
	approvals: number;
	minApprovals: number;
	startDate: bigint;
	endDate: bigint;
}

/** The getProposal fields the TokenVoting status needs. */
export interface TokenVotingProposal {
	executed: boolean;
	startDate: bigint;
	endDate: bigint;
	tally: { abstain: bigint; yes: bigint; no: bigint };
}

/** Multisig status at t(F) = `now` (Unix seconds). `hasSucceeded` is deliberately not an input. */
export function multisigStatus(p: MultisigProposal, now: number): ProposalStatus {
	const t = BigInt(now);
	if (p.executed) return "EXECUTED";
	if (t < p.startDate) return "PENDING";
	if (t <= p.endDate) return p.approvals >= p.minApprovals ? "EXECUTABLE" : "ACTIVE";
	return "EXPIRED";
}

/** TokenVoting status at t(F) = `now` (Unix seconds). */
export function tokenVotingStatus(p: Omit<TokenVotingProposal, "tally">, hasSucceeded: boolean, now: number): ProposalStatus {
	const t = BigInt(now);
	if (p.executed) return "EXECUTED";
	if (t < p.startDate) return "PENDING";
	if (t < p.endDate) return "ACTIVE";
	return hasSucceeded ? "ACCEPTED" : "REJECTED";
}

const uint16 = z.number().int().nonnegative();
const uint64 = z.bigint().nonnegative();

/** Multisig 1.3 getProposal: (executed, approvals, parameters, actions, allowFailureMap, targetConfig). */
export const multisigProposal = z
	.tuple([z.boolean(), uint16, z.object({ minApprovals: uint16, startDate: uint64, endDate: uint64 })], z.unknown())
	.transform(([executed, approvals, parameters]): MultisigProposal => ({ executed, approvals, ...parameters }));

/** TokenVoting 1.5 getProposal: (open, executed, parameters, tally, actions, allowFailureMap, targetConfig). */
export const tokenVotingProposal = z
	.tuple(
		[
			z.boolean(),
			z.boolean(),
			z.object({ startDate: uint64, endDate: uint64 }),
			z.object({ abstain: z.bigint().nonnegative(), yes: z.bigint().nonnegative(), no: z.bigint().nonnegative() }),
		],
		z.unknown(),
	)
	.transform(([, executed, parameters, tally]): TokenVotingProposal => ({ executed, ...parameters, tally }));

/** A proposal the state read considers. */
export interface ReadCandidate {
	plugin: Hex;
	proposal_id: string;
	/** The plugins row's kind. */
	kind: string;
	supported: number;
	/** The event's endDate (Unix seconds). */
	end_date: number | null;
	/** The stored `proposal_reads` status, or null before the first read. */
	status: string | null;
}

export interface ReadTarget {
	plugin: Hex;
	proposal_id: string;
	kind: ReadKind;
	end_date: number | null;
}

/** The candidates that are read this run: open (or never read) proposals of supported Multisig and TokenVoting plugins. */
export function readTargets(candidates: readonly ReadCandidate[]): ReadTarget[] {
	const out: ReadTarget[] = [];
	for (const c of candidates) {
		if (c.kind !== "multisig" && c.kind !== "tokenVoting") continue;
		if (c.supported !== 1 || isSettled(c.kind, c.status)) continue;
		out.push({ plugin: c.plugin.toLowerCase() as Hex, proposal_id: c.proposal_id, kind: c.kind, end_date: c.end_date });
	}
	return out;
}

/** Every proposal with its plugin's kind and support and its stored read status, in plugin and id order. */
export async function loadReadCandidates(db: D1Database): Promise<ReadCandidate[]> {
	const { results } = await db
		.prepare(
			`SELECT p.plugin AS plugin, p.proposal_id AS proposal_id, pl.kind AS kind, pl.supported AS supported, p.end_date AS end_date, r.status AS status
			 FROM proposals p
			 JOIN plugins pl ON pl.address = p.plugin
			 LEFT JOIN proposal_reads r ON r.plugin = p.plugin AND r.proposal_id = p.proposal_id
			 ORDER BY p.plugin, p.proposal_id`,
		)
		.all<ReadCandidate>();
	return results;
}

/** One target's positions in the call list. */
export interface PlannedRead {
	target: ReadTarget;
	getProposal: number;
	hasSucceeded: number;
	/** The execute simulation, or null when none is queued. */
	execute: number | null;
}

export interface ReadPlan {
	calls: StateCall[];
	reads: PlannedRead[];
}

/** Builds the call list for the targets at the pin. */
export function planReads(targets: readonly ReadTarget[], pin: Pin): ReadPlan {
	const calls: StateCall[] = [];
	const reads: PlannedRead[] = [];
	const push = (call: StateCall) => calls.push(call) - 1;
	for (const target of targets) {
		const id = BigInt(target.proposal_id);
		const abi = target.kind === "multisig" ? multisigAbi : tokenVotingAbi;
		const schema = target.kind === "multisig" ? multisigProposal : tokenVotingProposal;
		const getProposal = push(stateCall({ address: target.plugin, abi, functionName: "getProposal", args: [id], schema }));
		const hasSucceeded = push(stateCall({ address: target.plugin, abi, functionName: "hasSucceeded", args: [id], schema: z.boolean() }));
		const mayBeAccepted = target.kind === "tokenVoting" && (target.end_date === null || target.end_date <= pin.timestamp);
		const execute = mayBeAccepted
			? push(stateCall({ address: target.plugin, abi: tokenVotingAbi, functionName: "execute", args: [id], schema: z.unknown() }))
			: null;
		reads.push({ target, getProposal, hasSucceeded, execute });
	}
	return { calls, reads };
}

/** Turns the batch results into `proposal_reads` rows; a target whose needed getters reverted gets no row. */
export function readRows(plan: ReadPlan, results: readonly StateResult<unknown>[], pin: Pin): ProposalReadRow[] {
	const rows: ProposalReadRow[] = [];
	for (const read of plan.reads) {
		const proposal = results[read.getProposal];
		if (proposal?.status !== "success") continue;
		const base = { plugin: read.target.plugin, proposal_id: read.target.proposal_id, read_block: pin.number };
		if (read.target.kind === "multisig") {
			const p = proposal.result as MultisigProposal;
			const tally = JSON.stringify({ approvals: String(p.approvals), minApprovals: String(p.minApprovals) });
			rows.push({ ...base, status: multisigStatus(p, pin.timestamp), executable: null, tally });
			continue;
		}
		const p = proposal.result as TokenVotingProposal;
		const succeeded = results[read.hasSucceeded];
		let status: ProposalStatus;
		if (p.executed || BigInt(pin.timestamp) < p.endDate) status = tokenVotingStatus(p, false, pin.timestamp);
		else if (succeeded?.status === "success") status = tokenVotingStatus(p, succeeded.result as boolean, pin.timestamp);
		else continue;
		const simulation = read.execute === null ? undefined : results[read.execute];
		const executable = status === "ACCEPTED" && simulation ? (simulation.status === "success" ? 1 : 0) : null;
		const tally = JSON.stringify({ abstain: String(p.tally.abstain), yes: String(p.tally.yes), no: String(p.tally.no) });
		rows.push({ ...base, status, executable, tally });
	}
	return rows;
}

/** Upserts each read into `proposal_reads` and copies it onto its `proposals` row. */
export function readStatements(db: D1Database, rows: readonly ProposalReadRow[]): D1PreparedStatement[] {
	return rows.flatMap((r) => [
		db
			.prepare(
				`INSERT INTO proposal_reads (plugin, proposal_id, status, executable, tally, read_block) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (plugin, proposal_id) DO UPDATE SET status = excluded.status, executable = excluded.executable, tally = excluded.tally, read_block = excluded.read_block`,
			)
			.bind(r.plugin, r.proposal_id, r.status, r.executable, r.tally, r.read_block),
		db
			.prepare("UPDATE proposals SET status = ?, executable = ?, tally = ?, read_block = ? WHERE plugin = ? AND proposal_id = ?")
			.bind(r.status, r.executable, r.tally, r.read_block, r.plugin, r.proposal_id),
	]);
}

/**
 * The proposal part of §4 step 6: reads every open proposal at `pin` in one
 * Multicall3 batch and stores the results. Makes no RPC call when nothing is
 * open. Throws readState's aggregate RpcError when no state provider answers.
 */
export async function readProposals(client: RpcClient, db: D1Database, pin: Pin): Promise<ProposalReadRow[]> {
	const plan = planReads(readTargets(await loadReadCandidates(db)), pin);
	if (plan.calls.length === 0) return [];
	const results = await readState(client, pin.number, plan.calls);
	const rows = readRows(plan, results as StateResult<unknown>[], pin);
	if (rows.length > 0) await db.batch(readStatements(db, rows));
	return rows;
}
