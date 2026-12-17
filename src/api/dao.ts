// GET /api/v1/dao: the daoURI document (docs/PLAN.md §6). One D1 query.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { DAO_CONTEXT } from "./daoip2";
import { absolute, type ApiEnv, errorSchema, present } from "./http";
import { TAGS } from "./openapi";

/** The standard's subsidiary URIs plus our two extensions, as paths under PUBLIC_URL. */
export const DAO_URI_PATHS = {
	membersURI: "/api/v1/members",
	proposalsURI: "/api/v1/proposals",
	activityLogURI: "/api/v1/activity",
	governanceURI: "/api/v1/governance.md",
	contractsURI: "/api/v1/contracts",
	bodiesURI: "/api/v1/bodies",
	statusURI: "/api/v1/status",
	documentsURI: "/api/v1/documents",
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
		bodiesURI: absoluteUri.openapi({ description: "Extension: the governance bodies document." }),
		statusURI: absoluteUri.openapi({ description: "Extension: the sync status document." }),
		documentsURI: absoluteUri.openapi({ description: "Extension: the governance documents." }),
		homepage: z.url().openapi({ description: "Extension: the governance site." }),
	})
	.openapi("Dao");

export type DaoResponse = z.infer<typeof daoResponse>;

export const daoRoute = createRoute({
	method: "get",
	path: "/api/v1/dao",
	summary: "The daoURI document",
	description: "SuperBenefit DAO's daoURI document, which links to the other documents.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The DAOIP-2 daoURI document.", content: { "application/json": { schema: daoResponse } } },
		500: { description: "The data could not be read.", content: { "application/json": { schema: errorSchema } } },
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
		homepage: env.SITE_URL,
	};
}

export const daoHandler: RouteHandler<typeof daoRoute, ApiEnv> = async (c) => {
	const row = await c.env.DB.prepare("SELECT name, description FROM dao LIMIT 1").first<DaoQueryRow>();
	return c.json(daoDocumentOf(row, c.env), 200);
};
