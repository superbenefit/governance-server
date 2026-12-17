// GET /api/v1/proposals and GET /api/v1/proposals/{slug}: the DAOIP-2 proposals
// document and the proposal detail extension (docs/PLAN.md §6, route table,
// Compliance rules "Ids", "Proposal fields", "Proposal type", "Extension
// fields: proposal", Serving and Security).
//
// Standard fields: `id` is `eip155:1:<plugin>?proposalId=<decimal>`, `name`
// the title, `contentURI` `ipfs://<metadata CID>`, `status` the stored §4
// status verbatim, DAOIP-4's `"proposal-type"`, and `calls` the raw
// ProposalCreated actions as CallDataEVM from the DAO (which executes them).
// `status` is OPEN until the proposal is archived, then its outcome.
// Extension fields: slug, body (the plugin's CAIP-10 id), source ("aragon"),
// proposalTypeSource, summary, proposer (checksummed 0x address), tally (the
// final tally, once archived), startDate and endDate (Unix seconds), evidence
// (creation log, and execution log once archived) and links ({aragon: the
// Aragon app URL}). The list carries summaries only;
// the detail route adds description (sanitized HTML, as stored), actions
// (decoded with the vendored ABIs; raw when unknown) and, once archived, the
// proposal's activities. A legacy detail also carries markdown and authors. The list is in creation order (the ProposalCreated
// log's block and log index). Empty values are omitted. Legacy Snapshot records (#21,
// src/api/legacy.ts) are appended to the list after the on-chain ones and
// served on their `-L` slugs; they have source "snapshot", links {snapshot},
// no body and no evidence.
//
// The slug is the only request parameter. It is matched against SLUG_PATTERN
// by the route's schema before the handler runs, and a slug that fails it gets
// the JSON 404 without any D1 query (proposalHook).

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getAddress } from "viem";
import { DAO_ADDRESS } from "../sync/dao";
import { OPEN_STATUS, aragonAppUrl } from "../sync/proposals";
import { ACTIVITY_COLUMNS, type ActivityQueryRow, activityOf, activitySchema } from "./activity";
import { CONTEXT, aragonProposalId, caip10 } from "./daoip2";
import { SNAPSHOT_SOURCE, legacyDetailOf, legacyProposals } from "./legacy";
import { type ApiEnv, errorBody, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

/**
 * A proposal slug: an on-chain `<prefix>-<n>` (GCP-1, ADMIN-4, or the
 * plugin's lowercase address while its metadata is pending) or a legacy
 * `<n>-L`. The plan is silent on the pattern; n has no leading zero.
 */
export const SLUG_PATTERN = /^(?:[A-Za-z0-9]{1,64}-[1-9][0-9]{0,19}|[1-9][0-9]{0,19}-L)$/;

/** The `source` of an on-chain proposal. */
export const ARAGON_SOURCE = "aragon" as const;

const logRef = z
	.object({
		tx: z.string().openapi({ description: "Transaction hash." }),
		logIndex: z.int().optional().openapi({ description: "The log's index in its block." }),
	})
	.openapi("LogRef");

export const callSchema = z
	.object({
		type: z.literal("CallDataEVM"),
		operation: z.literal("call"),
		from: z.string().openapi({ description: "The DAO's checksummed 0x address: the DAO executes the call." }),
		to: z.string().openapi({ description: "The target's checksummed 0x address." }),
		value: z.string().openapi({ description: "Wei, decimal." }),
		data: z.string().openapi({ description: "Raw calldata, 0x hex." }),
	})
	.openapi("CallDataEVM");

export const actionSchema = z
	.object({
		to: z.string().openapi({ description: "The target's checksummed 0x address." }),
		value: z.string().openapi({ description: "Wei, decimal." }),
		data: z.string().openapi({ description: "Raw calldata, 0x hex." }),
		contract: z.string().optional().openapi({ description: "The contract interface used to decode the call (dao, multisig, token, erc20, …); omitted when the call could not be decoded." }),
		function: z.string().optional().openapi({ description: "The function name; omitted when the call could not be decoded.", example: "addAddresses" }),
		args: z.record(z.string(), z.unknown()).optional().openapi({ description: "The arguments by name: numbers as decimal strings, addresses and bytes as lowercase hex; omitted when the call could not be decoded." }),
	})
	.openapi("Action");

const proposalFields = {
	type: z.literal("proposal"),
	id: z.string().openapi({
		description: "eip155:1:<plugin address>?proposalId=<on-chain id, decimal>; for a legacy proposal https://snapshot.org/#/superbenefit.eth?proposalId=<snapshot id>.",
	}),
	name: z.string().optional().openapi({ description: "The title; omitted until the proposal's metadata has been read." }),
	contentURI: z.string().optional().openapi({ description: "ipfs://<metadata CID>; for a legacy proposal ipfs://<CID> of the signed proposal message Snapshot stored on IPFS." }),
	status: z.string().optional().openapi({
		description: "OPEN until the proposal is archived, then its outcome: EXECUTED, EXPIRED, ACCEPTED (passed but not executed) or REJECTED. A legacy proposal shows Snapshot's final state, closed.",
		example: "EXECUTED",
	}),
	"proposal-type": z.string().optional().openapi({ description: "DAOIP-4 proposal type; omitted when unknown.", example: "metagov/small-change" }),
	calls: z.array(callSchema),
	slug: z.string().openapi({ description: "The proposal's short name, such as GCP-1 or ADMIN-4. Legacy Snapshot proposals are 1-L, 2-L and so on.", example: "GCP-1" }),
	body: z.string().optional().openapi({ description: "CAIP-10 id of the plugin, as in /api/v1/bodies; omitted for a legacy proposal." }),
	source: z.enum([ARAGON_SOURCE, SNAPSHOT_SOURCE]).openapi({ description: "aragon for proposals voted on chain in Aragon. snapshot for legacy proposals, voted with signed messages stored on IPFS, with voting power read from token balances on chain." }),
	proposalTypeSource: z.enum(["declared", "derived"]).optional().openapi({
		description: "How the type was found: declared (a `Proposal type:` line in the description) or derived (worked out from the proposal's actions); omitted when there is no type.",
	}),
	summary: z.string().optional().openapi({ description: "The summary from the proposal's metadata; omitted when there is none." }),
	proposer: z.string().optional().openapi({ description: "The checksummed 0x address that created the proposal; omitted for a legacy proposal." }),
	tally: z.record(z.string(), z.unknown()).optional().openapi({
		description: "Archived proposals only: the final vote count, as decimal strings. For a legacy proposal, each choice's final Snapshot score.",
	}),
	startDate: z.int().optional().openapi({ description: "Unix seconds." }),
	endDate: z.int().optional().openapi({ description: "Unix seconds." }),
	evidence: z
		.object({ created: logRef, executed: logRef.optional() })
		.optional()
		.openapi({ description: "The ProposalCreated event, and the ProposalExecuted event once the proposal is executed and archived; omitted for a legacy proposal." }),
	links: z.object({
		aragon: z.string().optional().openapi({ description: "The proposal's page in the Aragon app (on-chain proposals)." }),
		snapshot: z.string().optional().openapi({ description: "The proposal's Snapshot page (legacy proposals)." }),
	}),
	snapshotBlock: z.int().optional().openapi({
		description: "Extension, legacy proposals only: the Ethereum block at which Snapshot read each voter's voting power from token balances.",
		example: 14314744,
	}),
};

export const proposalSchema = z.object(proposalFields).openapi("Proposal");

export const proposalsResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		type: z.literal("DAO"),
		name: z.string().optional(),
		proposals: z.array(proposalSchema),
	})
	.openapi("Proposals");

export const proposalDetailResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		...proposalFields,
		description: z.string().optional().openapi({ description: "An on-chain proposal's description, as sanitized HTML; omitted when there is none. A legacy proposal's text is in markdown instead." }),
		markdown: z.string().optional().openapi({ description: "Legacy proposals only: the proposal's text in Markdown, exactly as its author signed it on Snapshot." }),
		authors: z.array(z.string()).optional().openapi({ description: "Legacy proposals only: the authors the proposal's text names, when it names them. Snapshot records only the wallet that submitted it." }),
		actions: z.array(actionSchema),
		activities: z.array(activitySchema).optional().openapi({ description: "Archived proposals only: its creation, votes or approvals, and execution, in the order they happened." }),
	})
	.openapi("ProposalDetail");

export type Call = z.infer<typeof callSchema>;
export type Action = z.infer<typeof actionSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type ProposalsResponse = z.infer<typeof proposalsResponse>;
export type ProposalDetailResponse = z.infer<typeof proposalDetailResponse>;

export const proposalsRoute = createRoute({
	method: "get",
	path: "/api/v1/proposals",
	summary: "Proposals",
	description: "Every proposal, on-chain and legacy Snapshot, with its status, type and summary. A proposal is archived once it has ended or been executed, and its outcome is then final.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The proposals document.", headers: okHeaders, content: { "application/json": { schema: proposalsResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

export const proposalRoute = createRoute({
	method: "get",
	path: "/api/v1/proposals/{slug}",
	summary: "One proposal",
	description: "One proposal with its full description, its decoded actions and, once it is archived, its activity.",
	tags: [TAGS.EXTENSIONS],
	request: {
		params: z.object({
			slug: z
				.string()
				.regex(SLUG_PATTERN)
				.openapi({ param: { name: "slug", in: "path" }, example: "GCP-1", description: "The proposal's slug." }),
		}),
	},
	responses: {
		200: { description: "Extension: one proposal in full.", headers: okHeaders, content: { "application/json": { schema: proposalDetailResponse } } },
		404: { description: "No proposal has this slug, or the slug is malformed.", content: { "application/json": { schema: errorSchema } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** The row of PROPOSALS_HEAD_QUERY. */
export interface ProposalsHeadRow {
	name: string | null;
}

/** A proposals row with the log index of its execution log. */
export interface ProposalQueryRow {
	plugin: string;
	proposal_id: string;
	slug: string;
	status: string | null;
	proposal_type: string | null;
	proposal_type_source: string | null;
	title: string | null;
	summary: string | null;
	proposer: string | null;
	actions: string | null;
	tally: string | null;
	start_date: number | null;
	end_date: number | null;
	created_tx: string;
	executed_tx: string | null;
	metadata_cid: string | null;
	created_log_index: number | null;
	executed_log_index: number | null;
}

/** The detail row: the proposal and its description. */
export interface ProposalDetailRow extends ProposalQueryRow {
	description: string | null;
}

export const PROPOSALS_HEAD_QUERY = "SELECT name FROM dao LIMIT 1";

/** The proposals columns proposalOf() needs, with the execution log index from activities. */
const PROPOSAL_COLUMNS = `p.plugin, p.proposal_id, p.slug, p.status, p.proposal_type, p.proposal_type_source, p.title, p.summary, p.proposer,
p.actions, p.tally, p.start_date, p.end_date, p.created_tx, p.created_log_index, p.executed_tx, p.metadata_cid,
(SELECT a.log_index FROM activities a WHERE a.plugin = p.plugin AND a.proposal_id = p.proposal_id AND a.kind = 'executed' AND a.tx = p.executed_tx ORDER BY a.block, a.log_index LIMIT 1) AS executed_log_index`;

/**
 * Every proposal in creation order: the position of its ProposalCreated log.
 * Not rowid order, since the rebuild re-inserts open rows after the archived
 * ones. A row whose log is not stored comes last.
 */
export const PROPOSALS_QUERY = `SELECT ${PROPOSAL_COLUMNS} FROM proposals p
LEFT JOIN events e ON e.tx = p.created_tx AND e.log_index = p.created_log_index
ORDER BY e.block IS NULL, e.block, e.log_index, p.rowid`;

/** The proposal with slug ?1; no row when there is none. */
export const PROPOSAL_QUERY = `SELECT ${PROPOSAL_COLUMNS}, p.description FROM proposals p WHERE p.slug = ?1`;

/** The activities of the proposal with slug ?1, in (block, log index) order. */
export const PROPOSAL_ACTIVITIES_QUERY = `SELECT ${ACTIVITY_COLUMNS}
FROM activities a JOIN proposals p ON p.plugin = a.plugin AND p.proposal_id = a.proposal_id
WHERE p.slug = ?1 ORDER BY a.block, a.log_index`;

function parseJson(text: string | null): unknown {
	if (text === null) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored DecodedAction (src/sync/actions.ts), as far as the API reads it. */
interface StoredAction {
	to: string;
	value: string;
	data: string;
	contract?: string | null;
	function?: string | null;
	args?: Record<string, unknown> | null;
}

/** The stored actions JSON; entries without a to, value and data are skipped. */
function storedActions(text: string | null): StoredAction[] {
	const parsed = parseJson(text);
	if (!Array.isArray(parsed)) return [];
	return parsed.filter(
		(a): a is StoredAction => isObject(a) && typeof a.to === "string" && typeof a.value === "string" && typeof a.data === "string",
	);
}

/** §6 Proposal fields: one action as a CallDataEVM call from the DAO, with raw calldata. */
export function callOf(action: StoredAction): Call {
	return { type: "CallDataEVM", operation: "call", from: getAddress(DAO_ADDRESS), to: getAddress(action.to), value: action.value, data: action.data };
}

/** One decoded action as served; contract, function and args are omitted for a raw action. */
export function actionOf(action: StoredAction): Action {
	return {
		to: getAddress(action.to),
		value: action.value,
		data: action.data,
		contract: present(action.contract ?? null),
		function: present(action.function ?? null),
		args: isObject(action.args) ? action.args : undefined,
	};
}

/** One proposal as served in the list (no description). */
export function proposalOf(row: ProposalQueryRow): Proposal {
	const cid = present(row.metadata_cid);
	const tally = parseJson(row.tally);
	const source = row.proposal_type_source;
	return {
		type: "proposal",
		id: aragonProposalId(row.plugin, row.proposal_id),
		name: present(row.title),
		contentURI: cid === undefined ? undefined : `ipfs://${cid}`,
		status: present(row.status),
		"proposal-type": present(row.proposal_type),
		calls: storedActions(row.actions).map(callOf),
		slug: row.slug,
		body: caip10(row.plugin),
		source: ARAGON_SOURCE,
		proposalTypeSource: source === "declared" || source === "derived" ? source : undefined,
		summary: present(row.summary),
		proposer: row.proposer === null ? undefined : getAddress(row.proposer),
		tally: isObject(tally) ? tally : undefined,
		startDate: row.start_date ?? undefined,
		endDate: row.end_date ?? undefined,
		evidence: {
			created: { tx: row.created_tx, logIndex: row.created_log_index ?? undefined },
			executed: row.executed_tx === null ? undefined : { tx: row.executed_tx, logIndex: row.executed_log_index ?? undefined },
		},
		links: { aragon: aragonAppUrl(row.slug) },
	};
}

/** The proposals document from the two queries' rows, with the legacy Snapshot proposals appended. */
export function proposalsOf(head: ProposalsHeadRow | null, rows: readonly ProposalQueryRow[], legacy: readonly Proposal[] = legacyProposals()): ProposalsResponse {
	return { "@context": CONTEXT, type: "DAO", name: present(head?.name), proposals: [...rows.map(proposalOf), ...legacy] };
}

/** The detail document, or null when there is no row. */
export function proposalDetailOf(row: ProposalDetailRow | null, activities: readonly ActivityQueryRow[]): ProposalDetailResponse | null {
	if (row === null) return null;
	const proposal = proposalOf(row);
	return {
		"@context": CONTEXT,
		...proposal,
		description: present(row.description),
		actions: storedActions(row.actions).map(actionOf),
		activities: row.status === OPEN_STATUS ? undefined : activities.map(activityOf),
	};
}

export const proposalsHandler: RouteHandler<typeof proposalsRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [head, rows] = await db.batch<ProposalsHeadRow | ProposalQueryRow>([db.prepare(PROPOSALS_HEAD_QUERY), db.prepare(PROPOSALS_QUERY)]);
	return c.json(proposalsOf(((head?.results ?? [])[0] as ProposalsHeadRow | undefined) ?? null, (rows?.results ?? []) as ProposalQueryRow[]), 200);
};

export const proposalHandler: RouteHandler<typeof proposalRoute, ApiEnv> = async (c) => {
	const { slug } = c.req.valid("param");
	const db = c.env.DB;
	const [row, activities] = await db.batch<ProposalDetailRow | ActivityQueryRow>([
		db.prepare(PROPOSAL_QUERY).bind(slug),
		db.prepare(PROPOSAL_ACTIVITIES_QUERY).bind(slug),
	]);
	const head = ((row?.results ?? [])[0] as ProposalDetailRow | undefined) ?? null;
	// D1 holds on-chain proposals only; a `-L` slug is answered from the bundled Snapshot export.
	const detail = proposalDetailOf(head, (activities?.results ?? []) as ActivityQueryRow[]) ?? legacyDetailOf(slug);
	if (detail === null) return c.json(errorBody("not_found"), 404);
	return c.json(detail, 200);
};

/** Runs after the slug is validated: a slug that fails SLUG_PATTERN gets the JSON 404 before any D1 query. */
export function proposalHook(result: { success: boolean }, c: Context<ApiEnv>) {
	return result.success ? undefined : c.json(errorBody("not_found"), 404);
}
