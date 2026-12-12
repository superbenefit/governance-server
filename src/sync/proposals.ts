// Open proposals and proposal activities (docs/PLAN.md §4 Sync step 4,
// §4 "Derived data" (Open proposals), §4 "Archiving" (numbering, URL,
// activities), §5 `proposals`, `activities`).
//
// deriveProposals() builds the `proposals` rows of the open proposals: every
// ProposalCreated emitted by a discovered plugin that is not archived yet,
// numbered per slug prefix in creation order (GCP-1, SBP-1, ADMIN-1, …). An
// archived proposal keeps its stored slug and is not rebuilt, but it counts
// in its prefix's sequence, so open proposals are numbered after it.
//
// deriveActivities() builds the `activities` rows of given proposals from
// ProposalCreated, VoteCast, Approved and ProposalExecuted logs, matched by
// (plugin, proposalId) after every event is read, so the order of logs within
// a transaction does not matter (TokenVoting logs the creator's VoteCast
// before ProposalCreated). The archive step writes them with the final
// record; the rebuild never writes activities.
//
// Encodings (the plan is silent on them):
// - The slug prefix is the plugin row's slug (ADMIN, or the metadata's
//   processKey). While that metadata is pending the prefix is the plugin's
//   lowercase address, so the slug is still unique and NOT NULL; the next
//   rebuild after the metadata arrives renames it. Numbering counts every
//   plugin sharing a prefix together, so two plugins with the same prefix
//   (two Admin plugins, say) never produce the same slug.
//   An open proposal never takes a number an archived proposal holds: when
//   a plugin's prefix changes from its address after another plugin's later
//   proposals of that prefix were archived, those numbers are skipped.
// - An open row's `status` is OPEN; `tally` and `executed_tx` are NULL (the
//   archive step writes them). `proposer` is ProposalCreated's `creator`,
//   lowercase; `created_tx` and `created_log_index` are its log.
// - `title` and `summary` are the trimmed strings of the proposal's verified
//   metadata; `description` is its `description` passed through
//   sanitizeDescription(). All three are NULL while the metadata is pending.
// - `actions` is JSON.stringify(decodeActions(...)) of ProposalCreated's
//   actions with the discovered targets. `start_date`/`end_date` are the
//   event's startDate/endDate as Unix seconds.
// - `proposal_type` and `proposal_type_source` come from
//   resolveProposalType() (proposal-type.ts) over the raw metadata
//   description and the decoded actions; untyped proposals and invalid
//   declarations are returned alongside the rows, and apply.ts's
//   typeReport() reads the same lists back from the stored `proposals` and
//   `metadata` rows (§5 has no table for them).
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

/** The status of a proposal that is not archived yet (§4 "Archiving"). */
export const OPEN_STATUS = "OPEN";

/** The Aragon app's proposal page; `{SLUG}` is the proposal's slug (§4 "Archiving"). */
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

export interface ProposalRow {
	plugin: Hex;
	proposal_id: string;
	slug: string;
	/** OPEN, or the outcome once archived. */
	status: string;
	proposal_type: string | null;
	proposal_type_source: "declared" | "derived" | null;
	title: string | null;
	summary: string | null;
	/** Sanitized HTML. */
	description: string | null;
	proposer: Hex;
	/** JSON array of DecodedAction. */
	actions: string;
	/** JSON; archived proposals only. */
	tally: string | null;
	start_date: number | null;
	end_date: number | null;
	created_tx: Hex;
	created_log_index: number;
	executed_tx: Hex | null;
	metadata_cid: string | null;
}

export interface ActivityRow {
	kind: ActivityKind;
	plugin: Hex;
	proposal_id: string;
	member: Hex | null;
	option: string | null;
	weight: string | null;
	current: 0 | 1 | null;
	block: number;
	time: number;
	tx: Hex;
	log_index: number;
}

/** A declared `Proposal type:` value outside DAOIP-4's list (reported on /api/v1/status). */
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
	/** The plugins row's kind (admin, multisig, tokenVoting or unknown). */
	kind?: string | null;
}

export interface ProposalSources {
	/** Discovered plugins, in prepare order. */
	plugins: readonly ProposalPlugin[];
	/** The CID a ProposalCreated's metadata bytes name (apply.ts metadataCid). */
	metadataCid: (bytes: string) => string | null;
	/** The verified metadata of a CID as an object, or null. */
	metadataObject: (cid: string | null) => Record<string, unknown> | null;
	/** The archived proposals: not rebuilt, but counted in their prefix's numbering. */
	archived?: readonly ArchivedProposal[];
	targets?: ActionTargets;
}

/** An archived `proposals` row, as far as the rebuild needs it. */
export interface ArchivedProposal {
	plugin: string;
	proposal_id: string;
	slug: string;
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
	/** The open proposals. */
	proposals: ProposalRow[];
	/** Slugs of the open proposals without a type, in creation order. */
	untyped: string[];
	/** Invalid type declarations, in creation order. */
	invalidTypes: InvalidTypeDeclaration[];
}

/** A slug's prefix and number ("GCP-3" → ["GCP", 3]). */
function slugParts(slug: string): [string, number] {
	const dash = slug.lastIndexOf("-");
	return [slug.slice(0, dash), Number(slug.slice(dash + 1))];
}

/**
 * Derives the `proposals` rows of the open proposals (in creation order)
 * from the stored events. Pure; it sorts its input.
 */
export function deriveProposals(events: readonly TimedEvent[], sources: ProposalSources): DerivedProposals {
	const sorted = [...events].sort(byPosition);
	const targets = sources.targets ?? FIXED_TARGETS;
	const prefixOf = new Map(sources.plugins.map((p) => [p.address.toLowerCase(), p.slug ?? p.address.toLowerCase()]));
	const admins = new Set(sources.plugins.filter((p) => p.kind === "admin").map((p) => p.address.toLowerCase()));
	const archived = new Map((sources.archived ?? []).map((a) => [key(a.plugin, a.proposal_id), a.slug]));
	const taken = new Set(archived.values());

	const proposals = new Map<string, ProposalRow>();
	const seen = new Set<string>();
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
		if (seen.has(id)) continue;
		seen.add(id);
		const archivedSlug = archived.get(id);
		if (archivedSlug !== undefined) {
			// Archived: its slug is permanent; later proposals of its prefix are numbered after it.
			const [archivedPrefix, n] = slugParts(archivedSlug);
			counters.set(archivedPrefix, Math.max(counters.get(archivedPrefix) ?? 0, n));
			continue;
		}
		// Skip numbers an archived proposal already holds: one archived after a
		// later proposal of a plugin whose prefix was still its address.
		let number = counters.get(prefix) ?? 0;
		do number++;
		while (taken.has(`${prefix}-${number}`));
		counters.set(prefix, number);
		const cid = sources.metadataCid(String(args.metadata));
		const content = sources.metadataObject(cid);
		const description = text(content?.description);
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
			status: OPEN_STATUS,
			proposal_type: type.type,
			proposal_type_source: type.source,
			title: text(content?.title),
			summary: text(content?.summary),
			description: description === null ? null : sanitizeDescription(description),
			proposer: lower(args.creator),
			actions: JSON.stringify(actions),
			tally: null,
			start_date: seconds(args.startDate),
			end_date: seconds(args.endDate),
			created_tx: event.tx,
			created_log_index: event.log_index,
			executed_tx: null,
			metadata_cid: cid,
		});
	}
	return { proposals: [...proposals.values()], untyped, invalidTypes };
}

/**
 * Derives the `activities` rows (in block and log order) of the given
 * proposals from the stored events. Pure; it sorts its input.
 */
export function deriveActivities(events: readonly TimedEvent[], proposals: readonly { plugin: string; proposal_id: string }[]): ActivityRow[] {
	const sorted = [...events].sort(byPosition);
	const wanted = new Set(proposals.map((p) => key(p.plugin, p.proposal_id)));
	const activities: ActivityRow[] = [];
	const latest = new Map<string, ActivityRow>();
	for (const event of sorted) {
		const kind = ACTIVITY_EVENTS[event.name];
		if (kind === undefined) continue;
		const args = argsOf(event);
		const proposalId = String(args.proposalId);
		const id = key(event.address, proposalId);
		if (!wanted.has(id)) continue;
		const member = kind === "created" ? lower(args.creator) : kind === "vote" ? lower(args.voter) : kind === "approval" ? lower(args.approver) : null;
		const activity: ActivityRow = {
			kind,
			plugin: event.address,
			proposal_id: proposalId,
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
			const voter = `${id}:${kind}:${member}`;
			const previous = latest.get(voter);
			if (previous) previous.current = 0;
			latest.set(voter, activity);
		}
		activities.push(activity);
	}
	return activities;
}
