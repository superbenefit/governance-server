// Exports the retired Snapshot space to data/snapshot.json (docs/PLAN.md §4
// "Snapshot", §9 step 10). Run once, locally, with `npm run export-snapshot`;
// the output is committed and bundled with the Worker. Nothing in the file is
// entered by hand, and the Worker never calls Snapshot.
//
// The script pages through the space's proposals and votes on Snapshot's
// GraphQL API, validates every record, checks the totals against the space's
// own counts (16 proposals; each proposal's vote count, 101 in all), sorts
// both lists in creation order (ties by id) and writes the result with a
// fixed key order and no fetch timestamp, so running it again reproduces the
// file byte for byte.
//
// The functions are pure apart from main(), so the tests run them against a
// mocked fetch. The file runs under Node 22's type stripping: erasable syntax
// only, and no relative imports.

import { z } from "zod";

/** The retired space. */
export const SNAPSHOT_SPACE = "superbenefit.eth";
/** Snapshot's GraphQL endpoint. */
export const SNAPSHOT_GRAPHQL_URL = "https://hub.snapshot.org/graphql";
/** Records per GraphQL page (Snapshot's maximum `first`). */
export const PAGE_SIZE = 1000;
/** Per-request timeout. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** A proposal or vote id as Snapshot issues them: 32-byte lowercase hex, CIDv0 or CIDv1 (base32). */
export const SNAPSHOT_ID = /^(?:0x[0-9a-f]{64}|Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58})$/;

const snapshotId = z.string().regex(SNAPSHOT_ID);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const seconds = z.int().nonnegative();

/** One exported proposal; keys in this order in the file. */
export const snapshotProposal = z.object({
	id: snapshotId,
	ipfs: z.string(),
	author: address,
	created: seconds,
	start: seconds,
	end: seconds,
	snapshot: z.int().nonnegative(),
	state: z.string().min(1),
	type: z.string(),
	title: z.string(),
	body: z.string(),
	choices: z.array(z.string()),
	scores: z.array(z.number()),
	scores_total: z.number(),
	votes: z.int().nonnegative(),
	discussion: z.string(),
});

/** Snapshot's vote choice: an index from 1 for single-choice and basic votes, a list or a weight map for the other voting types. */
export const snapshotChoice = z.union([z.int(), z.array(z.int()), z.record(z.string(), z.number())]);

/** One exported vote; `proposal` is the proposal's id. */
export const snapshotVote = z.object({
	id: snapshotId,
	ipfs: z.string(),
	voter: address,
	created: seconds,
	proposal: snapshotId,
	choice: snapshotChoice,
	vp: z.number(),
	reason: z.string(),
});

/** data/snapshot.json. */
export const snapshotExport = z.object({
	space: z.literal(SNAPSHOT_SPACE),
	source: z.literal(SNAPSHOT_GRAPHQL_URL),
	proposals: z.array(snapshotProposal),
	votes: z.array(snapshotVote),
});

export type SnapshotProposal = z.infer<typeof snapshotProposal>;
export type SnapshotVote = z.infer<typeof snapshotVote>;
export type SnapshotExport = z.infer<typeof snapshotExport>;
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const SPACE_QUERY = `query Space($space: String!) { space(id: $space) { id proposalsCount } }`;

export const PROPOSALS_QUERY = `query Proposals($space: String!, $first: Int!, $skip: Int!) {
  proposals(first: $first, skip: $skip, where: { space: $space }, orderBy: "created", orderDirection: asc) {
    id ipfs author created start end snapshot state type title body choices scores scores_total votes discussion
  }
}`;

export const VOTES_QUERY = `query Votes($space: String!, $first: Int!, $skip: Int!) {
  votes(first: $first, skip: $skip, where: { space: $space }, orderBy: "created", orderDirection: asc) {
    id ipfs voter created choice vp reason proposal { id }
  }
}`;

/** Sends one GraphQL query and returns `data`; GraphQL errors, HTTP errors and timeouts throw. */
export async function graphql(fetchFn: Fetch, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
	const response = await fetchFn(SNAPSHOT_GRAPHQL_URL, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ query, variables }),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Snapshot answered HTTP ${response.status}`);
	const body = (await response.json()) as { data?: Record<string, unknown> | null; errors?: { message?: string }[] };
	if (body.errors !== undefined && body.errors.length > 0) throw new Error(`Snapshot GraphQL error: ${body.errors.map((e) => e.message ?? "?").join("; ")}`);
	if (body.data === undefined || body.data === null) throw new Error("Snapshot returned no data");
	return body.data;
}

/** Every record of a paged list query, page by page until a short page. */
export async function fetchAll(fetchFn: Fetch, query: string, key: string, pageSize = PAGE_SIZE): Promise<unknown[]> {
	const out: unknown[] = [];
	for (let skip = 0; ; skip += pageSize) {
		const data = await graphql(fetchFn, query, { space: SNAPSHOT_SPACE, first: pageSize, skip });
		const page = data[key];
		if (!Array.isArray(page)) throw new Error(`Snapshot returned no ${key} list`);
		out.push(...page);
		if (page.length < pageSize) return out;
	}
}

const byCreation = <T extends { created: number; id: string }>(a: T, b: T) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Validates the raw API records and builds the export: proposals and votes in
 * creation order, each vote's proposal flattened to its id. Throws when a
 * record does not validate, a vote names an unknown proposal, ids repeat, or
 * the totals differ from the counts Snapshot reports.
 */
export function buildExport(rawProposals: readonly unknown[], rawVotes: readonly unknown[], proposalsCount: number): SnapshotExport {
	const proposals = rawProposals.map((raw) => snapshotProposal.parse(raw)).sort(byCreation);
	const votes = rawVotes
		.map((raw) => {
			const vote = raw as Record<string, unknown> & { proposal?: { id?: unknown } | null };
			return snapshotVote.parse({ ...vote, proposal: vote.proposal?.id });
		})
		.sort(byCreation);
	if (proposals.length !== proposalsCount) throw new Error(`expected ${proposalsCount} proposals, got ${proposals.length}`);
	if (new Set(proposals.map((p) => p.id)).size !== proposals.length) throw new Error("repeated proposal id");
	if (new Set(votes.map((v) => v.id)).size !== votes.length) throw new Error("repeated vote id");
	const known = new Set(proposals.map((p) => p.id));
	for (const vote of votes) if (!known.has(vote.proposal)) throw new Error(`vote ${vote.id} names unknown proposal ${vote.proposal}`);
	for (const proposal of proposals) {
		const count = votes.filter((v) => v.proposal === proposal.id).length;
		if (count !== proposal.votes) throw new Error(`proposal ${proposal.id}: expected ${proposal.votes} votes, got ${count}`);
	}
	return snapshotExport.parse({ space: SNAPSHOT_SPACE, source: SNAPSHOT_GRAPHQL_URL, proposals, votes });
}

/** Fetches the whole space and builds the export. */
export async function exportSnapshot(fetchFn: Fetch, pageSize = PAGE_SIZE): Promise<SnapshotExport> {
	const space = (await graphql(fetchFn, SPACE_QUERY, { space: SNAPSHOT_SPACE })).space as { id?: unknown; proposalsCount?: unknown } | null;
	if (space === null || space === undefined || space.id !== SNAPSHOT_SPACE || typeof space.proposalsCount !== "number") {
		throw new Error(`Snapshot has no space ${SNAPSHOT_SPACE}`);
	}
	const proposals = await fetchAll(fetchFn, PROPOSALS_QUERY, "proposals", pageSize);
	const votes = await fetchAll(fetchFn, VOTES_QUERY, "votes", pageSize);
	return buildExport(proposals, votes, space.proposalsCount);
}

/** The file's text: two-space JSON with a final newline. */
export function serializeExport(data: SnapshotExport): string {
	return `${JSON.stringify(data, null, 2)}\n`;
}

interface NodeProcess {
	argv: string[];
	exitCode?: number;
}

async function main(): Promise<void> {
	// Node only; the specifier is a variable so the Worker's type check does not need Node's types.
	const fsModule = "node:fs/promises";
	const { writeFile } = (await import(fsModule)) as { writeFile: (path: URL, data: string) => Promise<void> };
	const data = await exportSnapshot((input, init) => fetch(input, init));
	const output = new URL("../data/snapshot.json", (import.meta as ImportMeta & { url: string }).url);
	await writeFile(output, serializeExport(data));
	console.log(`wrote ${output.pathname}: ${data.proposals.length} proposals, ${data.votes.length} votes`);
}

const proc = (globalThis as { process?: NodeProcess }).process;
const entry = proc?.argv[1];
if (entry !== undefined && (import.meta as ImportMeta & { url: string }).url === new URL(entry, "file:///").href) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : error);
		proc!.exitCode = 1;
	});
}
