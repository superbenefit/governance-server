// Legacy Snapshot records (docs/PLAN.md §4 "Snapshot", §4 "Proposal type",
// §6 Compliance rules "Ids" and "Proposal fields"). The retired space's
// proposals and votes come from data/snapshot.json, which
// scripts/export-snapshot.ts wrote once and which is bundled with the Worker:
// nothing here touches D1 or calls Snapshot.
//
// On Snapshot, a proposal and each vote are messages signed by the author's or
// voter's wallet (EIP-712). Snapshot checks the signature and pins the signed
// message to IPFS; its CID is the `ipfs` field of the export. Voting power is
// read from token balances at the proposal's snapshot block (an Ethereum block,
// the space's network). Signing costs no gas, so no vote is an Ethereum
// transaction: there is no tx or log index to point to.
//
// Proposals get the slugs `1-L` … `N-L` in the file's order (creation order).
// The id is `https://snapshot.org/#/superbenefit.eth?proposalId=<id>`;
// contentURI is `ipfs://<CID>`, the signed proposal on IPFS; links.snapshot is
// the proposal's Snapshot page; snapshotBlock is the block voting power was
// read at; markdown is the body exactly as signed; authors are the names an
// "Authors:" line of the text gives, from data/snapshot-authors.json (Snapshot
// records only the wallet that submitted a proposal); status is Snapshot's final `state`; the proposal type is a
// declaration line in the text, otherwise none (never derived and never
// reported as untyped). There are no calls, actions, plugin body, proposer or
// evidence. The tally maps each choice to its score; the dates are Snapshot's
// start and end.
//
// Each vote is one activity: id `…?voteId=<id>`, kind "vote", the voter as
// member, option the chosen choice's label, weight the voting power, time the
// vote's creation, ipfs the CID of the signed vote on IPFS.

import type { SnapshotExport, SnapshotProposal, SnapshotVote } from "../../scripts/export-snapshot";
import raw from "../../data/snapshot.json";
import authorsById from "../../data/snapshot-authors.json";
import { declaredType } from "../sync/proposal-type";
import type { Activity } from "./activity";
import { CONTEXT, SNAPSHOT_SPACE_URL, caip10, snapshotProposalId, snapshotVoteId } from "./daoip2";
import type { Proposal, ProposalDetailResponse } from "./proposals";

/** The bundled export. */
export const SNAPSHOT: SnapshotExport = raw as SnapshotExport;

/** The authors named in a legacy proposal's text, by Snapshot proposal id. */
const AUTHORS: Readonly<Record<string, string[]>> = authorsById;

/** The `source` of a legacy proposal. */
export const SNAPSHOT_SOURCE = "snapshot" as const;

/** The slug of the n-th legacy proposal (from 1). */
export function legacySlug(n: number): string {
	return `${n}-L`;
}

/** A legacy proposal's Snapshot page: its links.snapshot. */
export function snapshotPageUrl(proposalId: string): string {
	return `${SNAPSHOT_SPACE_URL}/proposal/${proposalId}`;
}

/** The label of a vote's choice: the choice's text for a single choice, else the choice as JSON. */
export function choiceLabel(proposal: SnapshotProposal | undefined, choice: SnapshotVote["choice"]): string {
	if (typeof choice === "number") return proposal?.choices[choice - 1] ?? String(choice);
	return JSON.stringify(choice);
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * A Snapshot body (Markdown) as safe HTML: each blank-line separated block is
 * one paragraph of escaped text, line breaks kept as <br> and each line's
 * leading indentation kept (it nests Markdown lists). No Markdown is
 * interpreted, so no markup from the text reaches the reader; the governance
 * site renders the Markdown from this escaped text.
 */
export function legacyDescription(body: string): string | undefined {
	const paragraphs = body
		.replace(/\r\n?/g, "\n")
		.split(/\n[ \t]*\n/)
		.map((block) => block.trim())
		.filter((block) => block !== "")
		.map((block) => `<p>${block.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string).replace(/[ \t]*\n/g, "<br>")}</p>`);
	return paragraphs.length === 0 ? undefined : paragraphs.join("");
}

/** One legacy proposal as served in the list. */
export function legacyProposalOf(proposal: SnapshotProposal, n: number): Proposal {
	const type = declaredType(proposal.body).type;
	const tally: Record<string, string> = {};
	proposal.choices.forEach((choice, i) => {
		const score = proposal.scores[i];
		if (score !== undefined) tally[choice] = String(score);
	});
	return {
		type: "proposal",
		id: snapshotProposalId(proposal.id),
		name: proposal.title.trim() === "" ? undefined : proposal.title,
		contentURI: `ipfs://${proposal.ipfs}`,
		status: proposal.state,
		"proposal-type": type ?? undefined,
		calls: [],
		slug: legacySlug(n),
		source: SNAPSHOT_SOURCE,
		proposalTypeSource: type === null ? undefined : "declared",
		tally: Object.keys(tally).length === 0 ? undefined : tally,
		startDate: proposal.start,
		endDate: proposal.end,
		links: { snapshot: snapshotPageUrl(proposal.id) },
		snapshotBlock: proposal.snapshot,
	};
}

/** One vote as an activity. */
export function legacyActivityOf(vote: SnapshotVote, proposal: SnapshotProposal, slug: string): Activity {
	return {
		id: snapshotVoteId(vote.id),
		type: "activity",
		proposal: { type: "proposal", id: snapshotProposalId(proposal.id), slug },
		member: { id: caip10(vote.voter) },
		kind: "vote",
		option: choiceLabel(proposal, vote.choice),
		weight: String(vote.vp),
		current: true,
		time: vote.created,
		ipfs: vote.ipfs,
	};
}

/** Every legacy proposal, slugs 1-L … N-L in creation order. */
export function legacyProposals(data: SnapshotExport = SNAPSHOT): Proposal[] {
	return data.proposals.map((proposal, i) => legacyProposalOf(proposal, i + 1));
}

/** Every legacy vote as an activity, in creation order. */
export function legacyActivities(data: SnapshotExport = SNAPSHOT): Activity[] {
	const slugs = new Map(data.proposals.map((p, i) => [p.id, { proposal: p, slug: legacySlug(i + 1) }]));
	return data.votes.flatMap((vote) => {
		const ref = slugs.get(vote.proposal);
		return ref === undefined ? [] : [legacyActivityOf(vote, ref.proposal, ref.slug)];
	});
}

/** The detail document of a legacy slug, or null when there is no such proposal. */
export function legacyDetailOf(slug: string, data: SnapshotExport = SNAPSHOT): ProposalDetailResponse | null {
	const match = /^([1-9][0-9]*)-L$/.exec(slug);
	if (match === null) return null;
	const n = Number(match[1]);
	const proposal = data.proposals[n - 1];
	if (proposal === undefined) return null;
	return {
		"@context": CONTEXT,
		...legacyProposalOf(proposal, n),
		description: legacyDescription(proposal.body),
		markdown: proposal.body,
		authors: AUTHORS[proposal.id],
		actions: [],
		activities: data.votes.filter((v) => v.proposal === proposal.id).map((vote) => legacyActivityOf(vote, proposal, slug)),
	};
}
