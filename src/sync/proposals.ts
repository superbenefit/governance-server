// The rebuild of the `proposals` and `activities` tables (docs/PLAN.md §4 Sync
// step 5, §4 "Derived data" (Activities), §4 "Proposal status" (numbering,
// URL), §5 `proposals`, `activities`, `proposal_reads`).
//
// Two passes over the stored events, so the order of logs within a
// transaction does not matter (TokenVoting logs the creator's VoteCast before
// ProposalCreated):
// 1. every ProposalCreated emitted by a discovered plugin becomes a proposal,
//    numbered per slug prefix in creation order (GCP-1, SBP-1, ADMIN-1, …);
// 2. ProposalCreated, VoteCast, Approved and ProposalExecuted logs become
//    activities of the proposal their (plugin, proposalId) names.
//
// Encodings (the plan is silent on them):
// - The slug prefix is the plugin row's slug (ADMIN, or the metadata's
//   processKey). While that metadata is pending the prefix is the plugin's
//   lowercase address, so the slug is still unique and NOT NULL; the next
//   rebuild after the metadata arrives renames it. Numbering counts every
//   plugin sharing a prefix together, so two plugins with the same prefix
//   (two Admin plugins, say) never produce the same slug.
// - `executed_tx` and the `executed` activity come from the plugin's
//   ProposalExecuted only. The DAO's Executed is not used: its callId is not
//   the proposal id, and the Admin plugin logs it before ProposalCreated.
// - `title` and `summary` are the trimmed strings of the proposal's verified
//   metadata; `description` is its `description` passed through
//   sanitizeDescription(). All three are NULL while the metadata is pending.
// - `actions` is JSON.stringify(decodeActions(...)) of ProposalCreated's
//   actions with the discovered targets. `start_date`/`end_date` are the
//   event's startDate/endDate as Unix seconds.
// - `status`, `executable`, `tally` and `read_block` are copied from the
//   proposal's `proposal_reads` row (NULL without one); the rebuild never
//   writes `proposal_reads`. `proposal_type` and `proposal_type_source` come
//   from resolveProposalType() (proposal-type.ts) over the raw metadata
//   description and the decoded actions; untyped proposals and invalid
//   declarations are returned alongside the rows for the status report, and
//   apply.ts's loadUntyped() and loadInvalidTypes() read the same lists back
//   from the stored `proposals` and `metadata` rows (§5 has no table for
//   them). An Admin plugin's proposal is always `EXECUTED` (§4 "Proposal
//   status": it executes in its creation transaction and has no getter), so
//   the rebuild sets that status itself and the state read never reads it.
// - Activities: `member` is the creator (created), voter (vote) or approver
//   (approval), NULL for executed. `option` is VoteCast's voteOption as a
//   decimal string (1 Abstain, 2 Yes, 3 No) and `weight` its votingPower as a
//   decimal string; both NULL for other kinds. `current` is 1 on the latest
//   vote or approval of each member per proposal and 0 on earlier ones, NULL
//   for created and executed.

import type { Hex } from "viem";
import { type ActionTargets, FIXED_TARGETS, type RawAction, decodeActions } from "./actions";
import type { TimedEvent } from "./discovery";
import { resolveProposalType } from "./proposal-type";
import { sanitizeDescription } from "./sanitize";
import { ADMIN_STATUS } from "./status";

/** The Aragon app's proposal page; `{SLUG}` is the proposal's slug (§4 "Proposal status"). */
export const ARAGON_APP_PROPOSAL_URL = "https://app.aragon.org/dao/ethereum-mainnet/sb.dao.eth/proposals/";

/** The proposal's page in the Aragon app. */
export function aragonAppUrl(slug: string): string {
	return `${ARAGON_APP_PROPOSAL_URL}${encodeURIComponent(slug)}`;
}

export type ActivityKind = "created" | "vote" | "approval" | "executed";

/** The plugin logs that become activities, by event name. */
export const ACTIVITY_EVENTS: Readonly<Record<string, ActivityKind>> = {
	ProposalCreated: "created",
	VoteCast: "vote",
	Approved: "approval",
	ProposalExecuted: "executed",
};

/** A `proposal_reads` row: the latest getter results, written by the state read (#11). */
export interface ProposalReadRow {
	plugin: string;
	proposal_id: string;
	status: string;
	executable: number | null;
	tally: string | null;
	read_block: number;
}

export interface ProposalRow {
	plugin: Hex;
	proposal_id: string;
	slug: string;
	status: string | null;
	executable: number | null;
	proposal_type: string | null;
	proposal_type_source: "declared" | "derived" | null;
	title: string | null;
	summary: string | null;
	/** Sanitized HTML. */
	description: string | null;
	/** JSON array of DecodedAction. */
	actions: string;
	tally: string | null;
	start_date: number | null;
	end_date: number | null;
	created_tx: Hex;
	executed_tx: Hex | null;
	metadata_cid: string | null;
	read_block: number | null;
}

export interface ActivityRow {
	kind: ActivityKind;
	proposal_slug: string;
	member: Hex | null;
	option: string | null;
	weight: string | null;
	current: 0 | 1 | null;
	block: number;
	time: number;
	tx: Hex;
	log_index: number;
}

/** A declared `Proposal type:` value outside DAOIP-4's list (reported on /v1/status). */
export interface InvalidTypeDeclaration {
	slug: string;
	plugin: Hex;
	proposal_id: string;
	/** The declared value, lowercased. */
	value: string;
}

/** What the proposals pass needs to know about each plugin. */
export interface ProposalPlugin {
	address: Hex;
	/** The slug prefix, or null while the plugin's metadata is pending. */
	slug: string | null;
	/** The plugins row's kind (admin, multisig, tokenVoting or unknown); Admin proposals are EXECUTED. */
	kind?: string | null;
}

export interface ProposalSources {
	/** Discovered plugins, in prepare order. */
	plugins: readonly ProposalPlugin[];
	/** The CID a ProposalCreated's metadata bytes name (apply.ts metadataCid). */
	metadataCid: (bytes: string) => string | null;
	/** The verified metadata of a CID as an object, or null. */
	metadataObject: (cid: string | null) => Record<string, unknown> | null;
	reads?: readonly ProposalReadRow[];
	targets?: ActionTargets;
}

type Args = Record<string, unknown>;
const argsOf = (event: TimedEvent): Args => JSON.parse(event.args) as Args;
const lower = (value: unknown): Hex => String(value).toLowerCase() as Hex;
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
const key = (plugin: string, proposalId: string) => `${plugin.toLowerCase()}:${proposalId}`;
const byPosition = (a: TimedEvent, b: TimedEvent) => a.block - b.block || a.log_index - b.log_index;
const seconds = (value: unknown): number | null => {
	if (value === undefined || value === null) return null;
	const n = Number(String(value));
	return Number.isSafeInteger(n) ? n : null;
};

export interface DerivedProposals {
	proposals: ProposalRow[];
	activities: ActivityRow[];
	/** Slugs of the proposals without a type, in creation order. */
	untyped: string[];
	/** Invalid type declarations, in creation order. */
	invalidTypes: InvalidTypeDeclaration[];
}

/**
 * Derives the `proposals` rows (in creation order) and `activities` rows (in
 * block and log order) from the stored events. Pure; it sorts its input.
 */
export function deriveProposals(events: readonly TimedEvent[], sources: ProposalSources): DerivedProposals {
	const sorted = [...events].sort(byPosition);
	const targets = sources.targets ?? FIXED_TARGETS;
	const prefixOf = new Map(sources.plugins.map((p) => [p.address.toLowerCase(), p.slug ?? p.address.toLowerCase()]));
	const admins = new Set(sources.plugins.filter((p) => p.kind === "admin").map((p) => p.address.toLowerCase()));
	const reads = new Map((sources.reads ?? []).map((r) => [key(r.plugin, r.proposal_id), r]));

	// Pass 1: one proposal per ProposalCreated of a discovered plugin.
	const proposals = new Map<string, ProposalRow>();
	const untyped: string[] = [];
	const invalidTypes: InvalidTypeDeclaration[] = [];
	const counters = new Map<string, number>();
	for (const event of sorted) {
		if (event.name !== "ProposalCreated") continue;
		const prefix = prefixOf.get(event.address);
		if (prefix === undefined) continue;
		const args = argsOf(event);
		const proposalId = String(args.proposalId);
		const id = key(event.address, proposalId);
		if (proposals.has(id)) continue;
		const number = (counters.get(prefix) ?? 0) + 1;
		counters.set(prefix, number);
		const cid = sources.metadataCid(String(args.metadata));
		const content = sources.metadataObject(cid);
		const description = text(content?.description);
		const read = reads.get(id);
		const admin = admins.has(event.address);
		const slug = `${prefix}-${number}`;
		const actions = decodeActions((args.actions ?? []) as RawAction[], targets);
		const type = resolveProposalType({ description: typeof content?.description === "string" ? content.description : null, actions, admin, admins });
		if (type.type === null) untyped.push(slug);
		for (const value of type.invalid) invalidTypes.push({ slug, plugin: event.address, proposal_id: proposalId, value });
		proposals.set(id, {
			plugin: event.address,
			proposal_id: proposalId,
			slug,
			status: admin ? ADMIN_STATUS : (read?.status ?? null),
			executable: read?.executable ?? null,
			proposal_type: type.type,
			proposal_type_source: type.source,
			title: text(content?.title),
			summary: text(content?.summary),
			description: description === null ? null : sanitizeDescription(description),
			actions: JSON.stringify(actions),
			tally: read?.tally ?? null,
			start_date: seconds(args.startDate),
			end_date: seconds(args.endDate),
			created_tx: event.tx,
			executed_tx: null,
			metadata_cid: cid,
			read_block: read?.read_block ?? null,
		});
	}

	// Pass 2: activities, attached by (plugin, proposalId) whatever their order.
	const activities: ActivityRow[] = [];
	const latest = new Map<string, ActivityRow>();
	for (const event of sorted) {
		const kind = ACTIVITY_EVENTS[event.name];
		if (kind === undefined) continue;
		const args = argsOf(event);
		const proposal = proposals.get(key(event.address, String(args.proposalId)));
		if (!proposal) continue;
		const member = kind === "created" ? lower(args.creator) : kind === "vote" ? lower(args.voter) : kind === "approval" ? lower(args.approver) : null;
		const activity: ActivityRow = {
			kind,
			proposal_slug: proposal.slug,
			member,
			option: kind === "vote" ? String(args.voteOption) : null,
			weight: kind === "vote" ? String(args.votingPower) : null,
			current: kind === "vote" || kind === "approval" ? 1 : null,
			block: event.block,
			time: event.time,
			tx: event.tx,
			log_index: event.log_index,
		};
		if (activity.current !== null) {
			const voter = `${proposal.slug}:${kind}:${member}`;
			const previous = latest.get(voter);
			if (previous) previous.current = 0;
			latest.set(voter, activity);
		}
		if (kind === "executed" && proposal.executed_tx === null) proposal.executed_tx = event.tx;
		activities.push(activity);
	}
	return { proposals: [...proposals.values()], activities, untyped, invalidTypes };
}
