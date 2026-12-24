// GET /api/v1/dao: the daoURI document (docs/PLAN.md §6). One D1 query.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { DAO_CONTEXT } from "./daoip2";
import { absolute, type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

/** The standard's subsidiary URIs plus our extensions, as paths under PUBLIC_URL. */
export const DAO_URI_PATHS = {
	membersURI: "/api/v1/members",
	proposalsURI: "/api/v1/proposals",
	activityLogURI: "/api/v1/activity",
	governanceURI: "/api/v1/governance.md",
	contractsURI: "/api/v1/contracts",
	bodiesURI: "/api/v1/bodies",
	statusURI: "/api/v1/status",
	documentsURI: "/api/v1/documents",
	cellsURI: "/api/v1/cells",
} as const;

const absoluteUri = z.url();

export const daoResponse = z
	.object({
		"@context": z.literal(DAO_CONTEXT),
		type: z.literal("DAO"),
		name: z.string().optional(),
		description: z.string().optional(),
		membersURI: absoluteUri,
		proposalsURI: absoluteUri,
		activityLogURI: absoluteUri,
		governanceURI: absoluteUri,
		contractsURI: absoluteUri,
		bodiesURI: absoluteUri.openapi({ description: "Extension: the URI of the governance bodies document." }),
		statusURI: absoluteUri.openapi({ description: "Extension: the URI of the sync status document." }),
		documentsURI: absoluteUri.openapi({ description: "Extension: the URI of the governance documents." }),
		cellsURI: absoluteUri.openapi({ description: "Extension: the URI of the DAO's cells." }),
		homepage: z.url().openapi({ description: "Extension: the governance website." }),
	})
	.openapi("Dao");

export type DaoResponse = z.infer<typeof daoResponse>;

export const daoRoute = createRoute({
	method: "get",
	path: "/api/v1/dao",
	summary: "DAO",
	description: "The DAO's name and description, with links to every other document. The DAO's on-chain daoURI should point here; /api/v1/status shows whether it does.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The daoURI document.", headers: okHeaders, content: { "application/json": { schema: daoResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

interface DaoQueryRow {
	name: string | null;
	description: string | null;
}

/** The daoURI document from the dao row and the PUBLIC_URL and SITE_URL vars. */
export function daoDocumentOf(row: DaoQueryRow | null, env: Pick<Env, "PUBLIC_URL" | "SITE_URL">): DaoResponse {
	const uri = (path: string) => absolute(env.PUBLIC_URL, path);
	return {
		"@context": DAO_CONTEXT,
		type: "DAO",
		name: present(row?.name),
		description: present(row?.description),
		membersURI: uri(DAO_URI_PATHS.membersURI),
		proposalsURI: uri(DAO_URI_PATHS.proposalsURI),
		activityLogURI: uri(DAO_URI_PATHS.activityLogURI),
		governanceURI: uri(DAO_URI_PATHS.governanceURI),
		contractsURI: uri(DAO_URI_PATHS.contractsURI),
		bodiesURI: uri(DAO_URI_PATHS.bodiesURI),
		statusURI: uri(DAO_URI_PATHS.statusURI),
		documentsURI: uri(DAO_URI_PATHS.documentsURI),
		cellsURI: uri(DAO_URI_PATHS.cellsURI),
		homepage: env.SITE_URL,
	};
}

export const daoHandler: RouteHandler<typeof daoRoute, ApiEnv> = async (c) => {
	const row = await c.env.DB.prepare("SELECT name, description FROM dao LIMIT 1").first<DaoQueryRow>();
	return c.json(daoDocumentOf(row, c.env), 200);
};
