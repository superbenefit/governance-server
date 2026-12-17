// GET /api/v1/documents: the governance documents (docs/PLAN.md §6, route
// table; R6). Extension: every published Markdown document of the governance
// repository, from the last commit ingestDocuments() loaded, with its front
// matter and body, except GOVERNANCE.md, which /api/v1/governance.md serves.
// The governance site builds its agreement and policy pages from it. Like bodies and status, a JSON-LD object holding the key its
// daoURI field names (§6 Extensions). Two D1 queries in one batch.
//
// Responses carry `Cache-Tag: documents`, which ingestDocuments() purges when
// the set changes, so the site's rebuild reads the new set.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { GOVERNANCE_DOCUMENT_PATH } from "../documents/archive";
import { DOCUMENTS_CACHE_TAG } from "../documents/ingest";
import { CONTEXT } from "./daoip2";
import { type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const documentSchema = z
	.object({
		path: z.string().openapi({ description: "Path in the governance repository.", example: "policies/metagovernance/voting-policy.md" }),
		title: z.string(),
		description: z.string().optional(),
		frontmatter: z.record(z.string(), z.unknown()).openapi({ description: "The document's whole front matter, title and description included." }),
		body: z.string().openapi({ description: "The Markdown after the front matter. Links between documents are relative repository paths." }),
	})
	.openapi("Document");

export const documentsResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		repository: z.url().openapi({ description: "The governance repository on GitHub." }),
		commit: z.string().optional().openapi({ description: "The commit the documents came from; omitted before the first load." }),
		documents: z.array(documentSchema).openapi({ description: "Sorted by path; empty before the first load." }),
	})
	.openapi("Documents");

export type DocumentEntry = z.infer<typeof documentSchema>;
export type DocumentsResponse = z.infer<typeof documentsResponse>;

export const documentsRoute = createRoute({
	method: "get",
	path: "/api/v1/documents",
	summary: "Governance documents",
	description: "The agreements, policies, proposal templates and guides in the governance repository, as Markdown. GOVERNANCE.md is served separately at /api/v1/governance.md.",
	tags: [TAGS.EXTENSIONS],
	responses: {
		200: {
			description: "Extension: the governance documents.",
			headers: okHeaders,
			content: { "application/json": { schema: documentsResponse } },
		},
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

export interface DocumentRow {
	path: string;
	title: string;
	description: string | null;
	frontmatter: string;
	body: string;
}

/** The documents response from the rows, the loaded commit and the repository (owner/name). */
export function documentsOf(rows: readonly DocumentRow[], commit: string | null, repo: string): DocumentsResponse {
	return {
		"@context": CONTEXT,
		repository: `https://github.com/${repo}`,
		commit: present(commit),
		documents: rows.map((row) => ({
			path: row.path,
			title: row.title,
			description: present(row.description),
			frontmatter: JSON.parse(row.frontmatter) as Record<string, unknown>,
			body: row.body,
		})),
	};
}

export const documentsHandler: RouteHandler<typeof documentsRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [rows, state] = await db.batch<DocumentRow | { documents_commit: string | null }>([
		db.prepare("SELECT path, title, description, frontmatter, body FROM documents WHERE path <> ?1 ORDER BY path").bind(GOVERNANCE_DOCUMENT_PATH),
		db.prepare("SELECT documents_commit FROM sync_state LIMIT 1"),
	]);
	const commit = (state?.results[0] as { documents_commit: string | null } | undefined)?.documents_commit ?? null;
	c.header("Cache-Tag", DOCUMENTS_CACHE_TAG);
	return c.json(documentsOf((rows?.results ?? []) as DocumentRow[], commit, c.env.GOVERNANCE_REPO), 200);
};
