// Archiving (docs/PLAN.md §4 Sync step 5, §4 "Archiving", §5 `proposals`,
// `activities`).
//
// sync() runs this step once the cursor has reached the pinned block `F`, so
// every event of a proposal up to `F` is stored. A proposal is finished when
// it has been executed (its plugin emitted ProposalExecuted) or its end date
// is before `F`'s timestamp; an Admin proposal executes in the transaction
// that creates it, so it is always finished. A finished proposal is archived
// once its own metadata and its plugin's metadata are in `metadata`; a CID
// recorded as undecodable (NULL json) counts as stored. Its final record (the
// outcome as `status`, `tally`, `executed_tx`) and its activities are written
// in one D1 batch(), and never again: the rebuild replaces only OPEN rows,
// and this step only reads OPEN rows. The row keeps the slug, title and
// other fields the rebuild gave it.
//
// Outcomes and tallies (§4 Archiving table):
// - Admin: EXECUTED, no tally, no read.
// - Multisig: EXECUTED if ProposalExecuted was emitted, else EXPIRED. Tally
//   from the Approved events, against the minApprovals of the plugin's last
//   MultisigSettingsUpdated before the ProposalCreated. No read.
// - TokenVoting: EXECUTED if ProposalExecuted was emitted, else ACCEPTED if
//   hasSucceeded, else REJECTED; tally from getProposal. The proposal is read
//   once at `F`: getProposal and hasSucceeded, one eth_call each, PublicNode
//   first, then the archive providers.
//
// Choices the plan leaves open:
// - `tally` is JSON with decimal strings: {"approvals","minApprovals"} for
//   Multisig (minApprovals omitted if no settings event precedes the
//   proposal) and {"abstain","yes","no"} for TokenVoting. `approvals` counts
//   distinct approvers.
// - `executed_tx` and the `executed` activity come from the plugin's
//   ProposalExecuted, the event that also decides the outcome.
// - Only proposals of supported plugins of a known kind are archived; one of
//   an unsupported build stays OPEN (the plugin is listed on /api/v1/status
//   until its ABI is added).
// - Each proposal is written in its own batch, in creation order. A failed
//   read or write stops the step; the proposals already written stay
//   archived and the rest are tried again next run.

import { type Hex, decodeFunctionResult, encodeFunctionData, numberToHex } from "viem";
import { z } from "zod";
import { tokenVotingAbi } from "../../abi";
import type { TimedEvent } from "./discovery";
import { ACTIVITY_EVENTS, type ActivityRow, OPEN_STATUS, deriveActivities } from "./proposals";
import { PUBLICNODE_HOST, type Provider } from "./providers";
import type { Pin, RpcClient } from "./rpc";

export type Outcome = "EXECUTED" | "EXPIRED" | "ACCEPTED" | "REJECTED";

/** An OPEN proposals row with what the archive step needs to know about it. */
export interface ArchiveCandidate {
	plugin: Hex;
	proposal_id: string;
	slug: string;
	end_date: number | null;
	/** The plugins row's kind. */
	kind: string | null;
	supported: number;
	/** 1 while the proposal's or its plugin's metadata is not in `metadata`. */
	pending: number;
}

/** Every OPEN proposal, in creation order, with its plugin and whether its metadata is pending. */
export const CANDIDATES_QUERY = `SELECT p.plugin AS plugin, p.proposal_id AS proposal_id, p.slug AS slug, p.end_date AS end_date,
	pl.kind AS kind, pl.supported AS supported,
	((p.metadata_cid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.cid = p.metadata_cid))
		OR (pl.metadata_cid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.cid = pl.metadata_cid))) AS pending
	FROM proposals p JOIN plugins pl ON pl.address = p.plugin
	WHERE p.status = ?
	ORDER BY p.rowid`;

/** The events the final records are computed from. */
export const ARCHIVE_EVENTS = [...Object.keys(ACTIVITY_EVENTS), "MultisigSettingsUpdated"];

/** The final record of one proposal. */
export interface FinalRecord {
	plugin: Hex;
	proposal_id: string;
	status: Outcome;
	/** JSON, or null (Admin). */
	tally: string | null;
	executed_tx: Hex | null;
	activities: ActivityRow[];
}

/** TokenVoting's state at `F`, as far as the outcome and tally need it. */
export interface TokenVotingRead {
	tally: { abstain: bigint; yes: bigint; no: bigint };
	hasSucceeded: boolean;
}

type Args = Record<string, unknown>;
const argsOf = (event: TimedEvent): Args => JSON.parse(event.args) as Args;
const byPosition = (a: TimedEvent, b: TimedEvent) => a.block - b.block || a.log_index - b.log_index;
const ARCHIVED_KINDS = new Set(["admin", "multisig", "tokenVoting"]);

/** The plugin's logs of one proposal, in block and log order. */
function proposalEvents(events: readonly TimedEvent[], c: Pick<ArchiveCandidate, "plugin" | "proposal_id">): TimedEvent[] {
	const plugin = c.plugin.toLowerCase();
	return events.filter((e) => e.address.toLowerCase() === plugin && e.name in ACTIVITY_EVENTS && String(argsOf(e).proposalId) === c.proposal_id);
}

/** The first ProposalExecuted of the proposal, if any. */
function executionOf(own: readonly TimedEvent[]): TimedEvent | undefined {
	return own.find((e) => e.name === "ProposalExecuted");
}

/**
 * The candidates to archive at `pinTime` (F's timestamp): finished, not
 * waiting for metadata, and of a supported plugin of a known kind. Pure.
 */
export function finishedCandidates(candidates: readonly ArchiveCandidate[], events: readonly TimedEvent[], pinTime: number): ArchiveCandidate[] {
	return candidates.filter((c) => {
		if (c.supported !== 1 || c.kind === null || !ARCHIVED_KINDS.has(c.kind) || c.pending) return false;
		if (c.kind === "admin") return true;
		if (executionOf(proposalEvents(events, c))) return true;
		return c.end_date !== null && c.end_date < pinTime;
	});
}

/** The minApprovals in force at the proposal's creation: the plugin's last MultisigSettingsUpdated before it. */
function minApprovalsAt(events: readonly TimedEvent[], plugin: string, created: TimedEvent | undefined): string | null {
	let value: string | null = null;
	for (const e of events) {
		if (e.address.toLowerCase() !== plugin || e.name !== "MultisigSettingsUpdated") continue;
		if (created && byPosition(e, created) > 0) break;
		value = String(argsOf(e).minApprovals);
	}
	return value;
}

/**
 * The final record of a finished proposal from its stored events (sorted
 * here) and, for TokenVoting, its read at `F`. Pure.
 */
export function finalRecord(c: ArchiveCandidate, allEvents: readonly TimedEvent[], read: TokenVotingRead | null = null): FinalRecord {
	const events = [...allEvents].sort(byPosition);
	const own = proposalEvents(events, c);
	const executed = executionOf(own);
	const base = { plugin: c.plugin, proposal_id: c.proposal_id, executed_tx: executed?.tx ?? null, activities: deriveActivities(events, [c]) };
	if (c.kind === "admin") return { ...base, status: "EXECUTED", tally: null };
	if (c.kind === "multisig") {
		const approvers = new Set(own.filter((e) => e.name === "Approved").map((e) => String(argsOf(e).approver).toLowerCase()));
		const minApprovals = minApprovalsAt(events, c.plugin.toLowerCase(), own.find((e) => e.name === "ProposalCreated"));
		const tally = { approvals: String(approvers.size), ...(minApprovals === null ? {} : { minApprovals }) };
		return { ...base, status: executed ? "EXECUTED" : "EXPIRED", tally: JSON.stringify(tally) };
	}
	if (c.kind === "tokenVoting") {
		if (read === null) throw new Error(`${c.slug}: TokenVoting proposal archived without its read at F`);
		const tally = { abstain: read.tally.abstain.toString(), yes: read.tally.yes.toString(), no: read.tally.no.toString() };
		return { ...base, status: executed ? "EXECUTED" : read.hasSucceeded ? "ACCEPTED" : "REJECTED", tally: JSON.stringify(tally) };
	}
	throw new Error(`${c.slug}: no outcome for plugin kind ${c.kind}`);
}

/** Providers for reads at `F`: PublicNode first, then the archive providers (no state window). */
export function isStateProvider(provider: Provider): boolean {
	return provider.host === PUBLICNODE_HOST || provider.capabilities.stateHistoryBlocks === null;
}

const hexData = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "hex data");
const tallySchema = z.object({ abstain: z.bigint().nonnegative(), yes: z.bigint().nonnegative(), no: z.bigint().nonnegative() });
/** TokenVoting 1.5 getProposal: (open, executed, parameters, tally, actions, allowFailureMap, targetConfig). */
const getProposalResult = z.tuple([z.boolean(), z.boolean(), z.unknown(), tallySchema], z.unknown()).transform(([, , , tally]) => tally);

/** One view call at `block`, decoded with the TokenVoting ABI and validated by `schema`. */
async function readTokenVoting<S extends z.ZodType>(
	client: RpcClient,
	block: number,
	plugin: Hex,
	functionName: "getProposal" | "hasSucceeded",
	proposalId: bigint,
	schema: S,
): Promise<z.output<S>> {
	const data = encodeFunctionData({ abi: tokenVotingAbi, functionName, args: [proposalId] });
	const result = hexData.transform((raw, ctx) => {
		let decoded: unknown;
		try {
			decoded = decodeFunctionResult({ abi: tokenVotingAbi, functionName, data: raw as Hex });
		} catch (error) {
			ctx.addIssue({ code: "custom", message: `${functionName} result does not decode: ${String(error)}` });
			return z.NEVER;
		}
		const parsed = schema.safeParse(decoded);
		if (!parsed.success) {
			ctx.addIssue({ code: "custom", message: `${functionName} failed validation: ${parsed.error.message}` });
			return z.NEVER;
		}
		return parsed.data as z.output<S>;
	});
	return client.call("eth_call", [{ to: plugin, data }, numberToHex(block)], result, {
		capable: isStateProvider,
		prefer: (provider) => provider.host === PUBLICNODE_HOST,
	}) as Promise<z.output<S>>;
}

/** Reads a TokenVoting proposal at `F`: getProposal's tally and hasSucceeded. */
export async function readTokenVotingProposal(client: RpcClient, pin: Pin, plugin: Hex, proposalId: string): Promise<TokenVotingRead> {
	const id = BigInt(proposalId);
	const tally = await readTokenVoting(client, pin.number, plugin, "getProposal", id, getProposalResult);
	const hasSucceeded = await readTokenVoting(client, pin.number, plugin, "hasSucceeded", id, z.boolean());
	return { tally, hasSucceeded };
}

/** The statements that write one final record: the row's outcome, tally and execution, and its activities. */
export function archiveStatements(db: D1Database, record: FinalRecord): D1PreparedStatement[] {
	return [
		db
			.prepare("UPDATE proposals SET status = ?, tally = ?, executed_tx = ? WHERE plugin = ? AND proposal_id = ? AND status = ?")
			.bind(record.status, record.tally, record.executed_tx, record.plugin, record.proposal_id, OPEN_STATUS),
		...record.activities.map((a) =>
			db
				.prepare("INSERT INTO activities (kind, plugin, proposal_id, member, option, weight, current, block, time, tx, log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(a.kind, a.plugin, a.proposal_id, a.member, a.option, a.weight, a.current, a.block, a.time, a.tx, a.log_index),
		),
	];
}

/** Archives the finished proposals at `pin`; returns how many were archived. */
export async function archive(client: RpcClient, db: D1Database, pin: Pin): Promise<number> {
	const { results: candidates } = await db.prepare(CANDIDATES_QUERY).bind(OPEN_STATUS).all<ArchiveCandidate>();
	if (candidates.length === 0) return 0;
	const names = ARCHIVE_EVENTS.map(() => "?").join(", ");
	const { results: events } = await db
		.prepare(`SELECT block, time, log_index, tx, address, name, args, topics, data FROM events WHERE name IN (${names}) ORDER BY block, log_index`)
		.bind(...ARCHIVE_EVENTS)
		.all<TimedEvent>();
	let archived = 0;
	for (const candidate of finishedCandidates(candidates, events, pin.timestamp)) {
		const read = candidate.kind === "tokenVoting" ? await readTokenVotingProposal(client, pin, candidate.plugin, candidate.proposal_id) : null;
		await db.batch(archiveStatements(db, finalRecord(candidate, events, read)));
		archived++;
	}
	return archived;
}
