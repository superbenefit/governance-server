// GET /api/v1/activity: the DAOIP-2 activity log (docs/PLAN.md §6, route table,
// Compliance rules "Ids" and "Extension fields: activity"). Two D1 queries in
// one batch: the DAO's name, then every activity with its
// proposal's plugin and on-chain id.
//
// One entry per creation, vote, approval and execution log of each archived
// proposal (the archive step writes them with the final record; an open
// proposal has none), in (block, log index) order. The id is `eip155:1:<tx hash>:<log index>`; the
// proposal is referenced by its DAOIP-2 id (and, as an extension, its slug).
// `member` is the creator, voter or approver. An execution log names no
// account, so for `executed` the member is the plugin that emitted
// ProposalExecuted: the body that executed the proposal (the plan is silent).
// The extension fields copy the activities row: kind, option (VoteCast's
// voteOption, "1" Abstain, "2" Yes, "3" No), weight (voting power, decimal),
// current (the member's latest vote or approval), block, time, tx, logIndex.
// Legacy Snapshot votes (#21, src/api/legacy.ts) are appended after the
// on-chain activities: id `https://snapshot.org/#/superbenefit.eth?voteId=<id>`,
// kind "vote", option the choice's label, weight the Snapshot voting power,
// ipfs the CID of the signed vote message Snapshot stored on IPFS, and no
// block, tx or logIndex (a Snapshot vote is a signed message, not a
// transaction).

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { CHAIN_ID, CONTEXT, aragonProposalId, caip10 } from "./daoip2";
import { legacyActivities } from "./legacy";
import { type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const activitySchema = z
	.object({
		id: z.string().openapi({
			description: "eip155:1:<tx hash>:<log index>; for a legacy Snapshot vote https://snapshot.org/#/superbenefit.eth?voteId=<snapshot id>.",
			example: "eip155:1:0x51cf…:12",
		}),
		type: z.literal("activity"),
		proposal: z
			.object({
				type: z.literal("proposal"),
				id: z.string().openapi({ description: "The proposal's DAOIP-2 id, as in /api/v1/proposals." }),
				slug: z.string().openapi({ description: "Extension: the proposal's slug.", example: "GCP-1" }),
			})
			.openapi({ description: "The proposal the activity belongs to." }),
		member: z
			.object({ id: z.string().openapi({ description: "CAIP-10 id: the creator, voter or approver; for an execution, the plugin that executed it." }) })
			.openapi({ description: "Who acted." }),
		kind: z.enum(["created", "vote", "approval", "executed"]).openapi({ description: "Extension: what happened." }),
		option: z.string().optional().openapi({ description: 'Votes only: "1" Abstain, "2" Yes or "3" No. For a legacy vote, the label of the Snapshot choice.' }),
		weight: z.string().optional().openapi({ description: "Votes only: voting power in token base units, as a decimal string. For a legacy vote, the Snapshot voting power." }),
		current: z.boolean().optional().openapi({ description: "Votes and approvals: true on the member's most recent vote or approval on this proposal." }),
		block: z.int().optional().openapi({ description: "Block number; omitted for a legacy vote." }),
		time: z.int().openapi({ description: "Unix seconds: the block time, or when a legacy vote was cast." }),
		tx: z.string().optional().openapi({ description: "Transaction hash; omitted for a legacy vote." }),
		logIndex: z.int().optional().openapi({ description: "Log index in the block; omitted for a legacy vote." }),
		ipfs: z.string().optional().openapi({
			description: "Extension, legacy votes only: the IPFS CID of the signed vote that Snapshot stored. Anyone can fetch it to check the voter's signature.",
			example: "bafkreifjswaioi7pjp7hyzlroit2in47jolko54ohdxqwwerpnatubwnje",
		}),
	})
	.openapi("Activity");

export const activityLogResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		type: z.literal("DAO"),
		name: z.string().optional(),
		activities: z.array(activitySchema),
	})
	.openapi("ActivityLog");

export type Activity = z.infer<typeof activitySchema>;
export type ActivityLogResponse = z.infer<typeof activityLogResponse>;

export const activityRoute = createRoute({
	method: "get",
	path: "/api/v1/activity",
	summary: "Activity",
	description: "Every creation, vote, approval and execution of archived proposals, then every vote on legacy Snapshot proposals. A proposal is archived once it has ended or been executed.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The activity log, in the order the events happened on chain, followed by the legacy votes.", headers: okHeaders, content: { "application/json": { schema: activityLogResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** The row of ACTIVITY_HEAD_QUERY. */
export interface ActivityHeadRow {
	name: string | null;
}

/** An activities row joined with its proposal's plugin and on-chain id. */
export interface ActivityQueryRow {
	kind: Activity["kind"];
	slug: string;
	member: string | null;
	option: string | null;
	weight: string | null;
	current: number | null;
	block: number;
	time: number;
	tx: string;
	log_index: number;
	plugin: string;
	proposal_id: string;
}

export const ACTIVITY_HEAD_QUERY = "SELECT name FROM dao LIMIT 1";

/** The columns activityOf() needs, from `activities a JOIN proposals p`. */
export const ACTIVITY_COLUMNS = "a.kind, p.slug, a.member, a.option, a.weight, a.current, a.block, a.time, a.tx, a.log_index, a.plugin, a.proposal_id";

export const ACTIVITIES_QUERY = `SELECT ${ACTIVITY_COLUMNS}
FROM activities a JOIN proposals p ON p.plugin = a.plugin AND p.proposal_id = a.proposal_id
ORDER BY a.block, a.log_index`;

/** §6 Ids: an on-chain activity's id, `eip155:1:<tx hash>:<log index>`. */
export function activityId(tx: string, logIndex: number): string {
	return `eip155:${CHAIN_ID}:${tx.toLowerCase()}:${logIndex}`;
}

/** One activity as served. */
export function activityOf(row: ActivityQueryRow): Activity {
	const member = present(row.member) ?? row.plugin;
	return {
		id: activityId(row.tx, row.log_index),
		type: "activity",
		proposal: { type: "proposal", id: aragonProposalId(row.plugin, row.proposal_id), slug: row.slug },
		member: { id: caip10(member) },
		kind: row.kind,
		option: present(row.option),
		weight: present(row.weight),
		current: row.current === null ? undefined : row.current === 1,
		block: row.block,
		time: row.time,
		tx: row.tx,
		logIndex: row.log_index,
	};
}

/** The activity log from the two queries' rows, with the legacy Snapshot votes appended. */
export function activityLogOf(head: ActivityHeadRow | null, rows: readonly ActivityQueryRow[], legacy: readonly Activity[] = legacyActivities()): ActivityLogResponse {
	return { "@context": CONTEXT, type: "DAO", name: present(head?.name), activities: [...rows.map(activityOf), ...legacy] };
}

export const activityHandler: RouteHandler<typeof activityRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [head, rows] = await db.batch<ActivityHeadRow | ActivityQueryRow>([db.prepare(ACTIVITY_HEAD_QUERY), db.prepare(ACTIVITIES_QUERY)]);
	return c.json(activityLogOf(((head?.results ?? [])[0] as ActivityHeadRow | undefined) ?? null, (rows?.results ?? []) as ActivityQueryRow[]), 200);
};
