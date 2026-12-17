// GET /api/v1/status: the status extension document (docs/PLAN.md §6, route
// table and Registration). Two D1 queries in one batch: sync_state with the
// dao row and the unsupported plugins, then the proposals' type report.
//
// The fields named in §6 keep the plan's spelling (`last_run_at`,
// `last_error`), and the rest of the object follows it in snake_case. Empty values are omitted, so `last_error` is absent after a
// clean run. Registration compares the on-chain daoURI (`dao.dao_uri`, from
// `NewURI`) with PUBLIC_URL + /api/v1/dao, exactly.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { TYPE_REPORT_QUERY, type TypeReportRow, typeReport } from "../sync/apply";
import { pluginLabel } from "./contracts";
import { daoRoute } from "./dao";
import { aragonProposalId, CONTEXT, caip10 } from "./daoip2";
import { absolute, type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

const proposalRef = {
	slug: z.string().openapi({ example: "GCP-1" }),
	id: z.string().openapi({ description: "The proposal's id, as in /api/v1/proposals." }),
};

export const statusSchema = z
	.object({
		last_run_at: z.int().optional().openapi({ description: "When the last sync started, Unix seconds; omitted before the first sync." }),
		last_error: z.string().optional().openapi({ description: "The error from the last sync; omitted when it succeeded." }),
		unsupported_plugins: z
			.array(
				z.object({
					id: z.string().openapi({ description: "CAIP-10 id of the plugin." }),
					name: z.string(),
					kind: z.string(),
					build: z.string().optional(),
					slug: z.string().optional(),
					installed: z.boolean().openapi({ description: "True while the plugin is installed on the DAO." }),
				}),
			)
			.openapi({ description: "Plugins the server cannot read. Their settings and members are not tracked, and their proposals' actions are shown as raw calldata." }),
		untyped_proposals: z.array(z.object(proposalRef)).openapi({ description: "Proposals that have no proposal type." }),
		invalid_type_declarations: z
			.array(z.object({ ...proposalRef, value: z.string().openapi({ description: "The type the line names, in lowercase." }) }))
			.openapi({ description: "Proposals whose `Proposal type:` line names a type that is not in DAOIP-4. The line is ignored." }),
		documents: z
			.object({
				commit: z.string().optional().openapi({ description: "The governance repository commit the documents come from; omitted before the first load." }),
				checked_at: z.int().optional().openapi({ description: "When the documents were last checked, Unix seconds; omitted before the first check." }),
				error: z.string().optional().openapi({ description: "The error from the last check, or from a failed request to rebuild the website; omitted when there is none." }),
			})
			.openapi({ description: "The state of the governance documents served at /api/v1/documents." }),
		registration: z
			.object({
				dao_uri: z.string().optional().openapi({ description: "The DAO's on-chain daoURI; omitted while it is empty." }),
				expected: z.url().openapi({ description: "The URI of this server's daoURI document." }),
				points_here: z.boolean().openapi({ description: "True when the on-chain daoURI equals `expected`." }),
			})
			.openapi({ description: "Whether the DAO's on-chain daoURI points to this server." }),
	})
	.openapi("Status");

export const statusResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		status: statusSchema,
	})
	.openapi("StatusDocument");

export type Status = z.infer<typeof statusSchema>;
export type StatusResponse = z.infer<typeof statusResponse>;

export const statusRoute = createRoute({
	method: "get",
	path: "/api/v1/status",
	summary: "Sync status",
	description: "Whether the data sync is working, and where the data is incomplete.",
	tags: [TAGS.EXTENSIONS],
	responses: {
		200: { description: "Extension: the sync status.", headers: okHeaders, content: { "application/json": { schema: statusResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** The plugin columns of each unsupported_plugins entry (a JSON array in HeadRow). */
interface UnsupportedPlugin {
	address: string;
	kind: string | null;
	build: string | null;
	slug: string | null;
	name: string | null;
	installed_block: number | null;
	uninstalled_block: number | null;
}

export interface StatusHeadRow {
	last_run_at: number | null;
	last_error: string | null;
	documents_commit: string | null;
	documents_checked_at: number | null;
	documents_error: string | null;
	dao_uri: string | null;
	/** JSON array of UnsupportedPlugin, in prepare order. */
	unsupported: string | null;
}

function unsupportedOf(text: string | null): UnsupportedPlugin[] {
	try {
		const parsed: unknown = JSON.parse(text ?? "[]");
		return Array.isArray(parsed) ? (parsed as UnsupportedPlugin[]) : [];
	} catch {
		return [];
	}
}

/** The status document from the two queries' rows and PUBLIC_URL. */
export function statusOf(head: StatusHeadRow | null, types: readonly TypeReportRow[], env: Pick<Env, "PUBLIC_URL">): StatusResponse {
	const report = typeReport(types);
	const bySlug = new Map(types.map((row) => [row.slug, row]));
	const ref = (slug: string) => {
		const row = bySlug.get(slug);
		return { slug, id: row ? aragonProposalId(row.plugin, row.proposal_id) : slug };
	};
	const expected = absolute(env.PUBLIC_URL, daoRoute.path);
	const daoUri = present(head?.dao_uri);
	return {
		"@context": CONTEXT,
		status: {
			last_run_at: head?.last_run_at ?? undefined,
			last_error: present(head?.last_error),
			unsupported_plugins: unsupportedOf(head?.unsupported ?? null).map((p) => ({
				id: caip10(p.address),
				name: pluginLabel(p),
				kind: p.kind ?? "unknown",
				build: present(p.build),
				slug: present(p.slug),
				installed: p.installed_block !== null && p.uninstalled_block === null,
			})),
			untyped_proposals: report.untyped.map(ref),
			invalid_type_declarations: report.invalidTypes.map((d) => ({ ...ref(d.slug), value: d.value })),
			documents: {
				commit: present(head?.documents_commit),
				checked_at: head?.documents_checked_at ?? undefined,
				error: present(head?.documents_error),
			},
			registration: { dao_uri: daoUri, expected, points_here: daoUri === expected },
		},
	};
}

/** sync_state, the dao row's daoURI and the unsupported plugins (prepare order) as a JSON array. */
export const STATUS_QUERY = `SELECT s.last_run_at, s.last_error, s.documents_commit, s.documents_checked_at, s.documents_error, d.dao_uri,
	(SELECT json_group_array(json_object('address', address, 'kind', kind, 'build', build, 'slug', slug, 'name', name,
		'installed_block', installed_block, 'uninstalled_block', uninstalled_block))
	 FROM (SELECT * FROM plugins WHERE supported = 0 ORDER BY rowid)) AS unsupported
FROM sync_state s LEFT JOIN dao d LIMIT 1`;

export const statusHandler: RouteHandler<typeof statusRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [head, types] = await db.batch<StatusHeadRow | TypeReportRow>([db.prepare(STATUS_QUERY), db.prepare(TYPE_REPORT_QUERY)]);
	return c.json(statusOf((head?.results[0] as StatusHeadRow | undefined) ?? null, (types?.results ?? []) as TypeReportRow[], c.env), 200);
};
