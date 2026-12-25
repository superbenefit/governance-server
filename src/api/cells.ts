// The cells (docs/PLAN.md §4 Cells, §6 route table):
//
//   GET /api/v1/cells                    every cell with its members (extension, `cellsURI`)
//   GET /api/v1/cells/schema.json        the cell file's front matter as JSON Schema
//   GET /api/v1/cells/{slug}             one cell's daoURI document
//   GET /api/v1/cells/{slug}/members     its members document
//   GET /api/v1/cells/{slug}/member-of   what it is a member of (extension, `memberOfURI`)
//   GET /api/v1/cells/{slug}/documents   its own governance documents (extension, `documentsURI`)
//
// A cell is not a DAO, so its document has the type DAOIP-2 suggests for other
// entities, "Entity". All the routes but the last two build the same list from
// the stored cell files, accounts and members, in one D1 batch, since a cell's
// entry names the cells among its members and the ones it belongs to.
//
// A cell with a file goes by its slug. One known only as a signer of
// Operational Governance goes by its account's lowercase address, which no file
// can use as a slug.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getAddress } from "viem";
import { z as zod } from "zod";
import { CELLS_CACHE_TAG } from "../cells/repositories";
import { CELL_SLUG, CELL_SLUG_MAX, type CellData, cellSchema } from "../cells/schema";
import { CELL_BODY_SLUG } from "../sync/dao";
import { DAO_URI_PATHS, daoRoute } from "./dao";
import { CONTEXT, DAO_CONTEXT, caip10 } from "./daoip2";
import { type DocumentRow, documentsOf, documentsResponse } from "./documents";
import { type ApiEnv, absolute, errorBody, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const CELLS_PATH = DAO_URI_PATHS.cellsURI;

export const cellRefSchema = z
	.object({
		slug: z.string().openapi({ example: "aifs" }),
		name: z.string(),
		daoURI: z.url().openapi({ description: "The cell's DAOIP-2 document." }),
	})
	.openapi("CellRef");

export const cellMemberSchema = z
	.object({
		id: z.string().openapi({ description: "CAIP-10 id, checksummed.", example: "eip155:1:0x0000000000000000000000000000000000000000" }),
		address: z.string().openapi({ description: "Extension: the checksummed address." }),
		ensName: z.string().optional().openapi({ description: "Extension: the primary ENS name; omitted when there is none." }),
		source: z.enum(["safe", "file"]).openapi({ description: "Extension: how the membership is known. safe: an owner of the cell's Safe. file: a cell that the cell's file lists." }),
		cell: cellRefSchema.optional().openapi({ description: "Extension: the cell this member is; omitted when it is not a cell." }),
	})
	.openapi("CellMember");

export const membershipOfSchema = z
	.object({
		type: z.enum(["DAO", "Entity"]).openapi({ description: "DAO for SuperBenefit DAO, Entity for a cell." }),
		name: z.string().optional(),
		slug: z.string().optional().openapi({ description: "The cell's slug; omitted for the DAO." }),
		daoURI: z.url(),
	})
	.openapi("CellMembershipOf");

const cellFields = {
	slug: z.string().openapi({ description: "The cell's name in this API: its file's name, or its account's lowercase address while it has no file.", example: "aifs" }),
	id: z.string().openapi({ description: "CAIP-10 id of the cell's account, checksummed." }),
	address: z.string().openapi({ description: "The account's checksummed address." }),
	ensName: z.string().optional().openapi({ description: "The account's primary ENS name; omitted when there is none." }),
	state: z.enum(["detected", "set-up", "linked", "self-hosted"]).openapi({
		description:
			"detected: known only as a signer of Operational Governance. set-up: it has a cell file. linked: its account's ENS name also has a daoURI record that points at its document here. self-hosted: it hosts its own document, which this server has read.",
	}),
	source: z.literal("safe").optional().openapi({ description: "Where the member list comes from. Omitted when the account is not a Safe, so the cell still needs setting up, and before the first read." }),
	threshold: z.int().optional().openapi({ description: "How many of the Safe's owners must sign." }),
	file: z.url().optional().openapi({ description: "The cell's file on GitHub; omitted when it has none." }),
	website: z.url().optional(),
	avatar: z.url().optional(),
	repository: z.url().optional().openapi({ description: "The cell's own governance repository on GitHub." }),
	readAt: z.int().optional().openapi({ description: "When the account was last read, Unix seconds; omitted before the first read." }),
	block: z.int().optional().openapi({ description: "The Ethereum block it was read at." }),
	error: z.string().optional().openapi({ description: "The error from the last read; the rest is then from the last good one. A cell whose account has never been read says so here, with the reason. Omitted when there is none." }),
};

export const cellEntrySchema = z
	.object({
		...cellFields,
		name: z.string().openapi({ description: "From the cell's file or its own document; otherwise its ENS name or short address." }),
		description: z.string().optional(),
		about: z.string().optional().openapi({ description: "The longer description in the cell's file, in Markdown." }),
		daoURI: z.url().openapi({ description: "The cell's DAOIP-2 document: hosted here, or its own." }),
		members: z.array(cellMemberSchema).openapi({ description: "Direct members only, by address." }),
		memberOf: z.array(membershipOfSchema).openapi({ description: "The DAO, when the cell signs for Operational Governance, and the cells it is a member of." }),
	})
	.openapi("Cell");

export const cellsResponse = z.object({ "@context": z.literal(CONTEXT), cells: z.array(cellEntrySchema) }).openapi("Cells");

export const cellResponse = z
	.object({
		"@context": z.literal(DAO_CONTEXT),
		type: z.literal("Entity"),
		name: z.string(),
		description: z.string().optional(),
		membersURI: z.url(),
		memberOfURI: z.url().openapi({ description: "Extension: the URI of what the cell is a member of." }),
		documentsURI: z.url().optional().openapi({ description: "Extension: the URI of the cell's governance documents; omitted when it has no repository of its own." }),
		about: z.string().optional().openapi({ description: "Extension: the longer description in the cell's file, in Markdown." }),
		...cellFields,
	})
	.openapi("CellDocument");

export const cellMembersResponse = z
	.object({ "@context": z.literal(CONTEXT), type: z.literal("Entity"), name: z.string(), members: z.array(cellMemberSchema) })
	.openapi("CellMembers");

export const cellMemberOfResponse = z
	.object({ "@context": z.literal(CONTEXT), type: z.literal("Entity"), name: z.string(), memberOf: z.array(membershipOfSchema) })
	.openapi("CellMemberOf");

export type CellRef = z.infer<typeof cellRefSchema>;
export type CellMember = z.infer<typeof cellMemberSchema>;
export type CellEntry = z.infer<typeof cellEntrySchema>;
type MembershipOf = z.infer<typeof membershipOfSchema>;

/** A slug, or the lowercase address of a cell without a file. */
export const CELL_ID = new RegExp(`${CELL_SLUG.source}|^0x[0-9a-f]{40}$`);

const params = z.object({
	slug: z
		.string()
		.max(CELL_SLUG_MAX)
		.regex(CELL_ID)
		.openapi({ param: { name: "slug", in: "path" }, example: "aifs", description: "The cell's slug, as in /api/v1/cells." }),
});

const ERRORS = {
	500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
	...SHARED_RESPONSES,
};
const NOT_FOUND = { 404: { description: "No cell has this slug, or the slug is malformed.", content: { "application/json": { schema: errorSchema } } } };
const ok = <S extends z.ZodType>(description: string, schema: S) => ({ 200: { description, headers: okHeaders, content: { "application/json": { schema } } } });

export const cellsRoute = createRoute({
	method: "get",
	path: CELLS_PATH,
	summary: "Cells",
	description: "Every cell with its account, its members and the cells it belongs to. Cells are the signers of Operational Governance and the cells with a file in the governance repository.",
	tags: [TAGS.EXTENSIONS],
	responses: { ...ok("Extension: the cells.", cellsResponse), ...ERRORS },
});

export const cellFileSchemaRoute = createRoute({
	method: "get",
	path: `${CELLS_PATH}/schema.json`,
	summary: "Cell file schema",
	description: "The JSON Schema of a cell file's front matter, generated from the schema this server reads cell files with.",
	tags: [TAGS.EXTENSIONS],
	responses: { ...ok("The JSON Schema, Draft 2020-12.", z.record(z.string(), z.unknown())), ...SHARED_RESPONSES },
});

export const cellRoute = createRoute({
	method: "get",
	path: `${CELLS_PATH}/{slug}`,
	summary: "One cell",
	description: "A cell's own DAOIP-2 document. A cell can point a daoURI at it.",
	tags: [TAGS.EXTENSIONS],
	request: { params },
	responses: { ...ok("The cell's daoURI document.", cellResponse), ...NOT_FOUND, ...ERRORS },
});

export const cellMembersRoute = createRoute({
	method: "get",
	path: `${CELLS_PATH}/{slug}/members`,
	summary: "A cell's members",
	description: "The members of one cell. A member that is itself a cell carries a link to that cell.",
	tags: [TAGS.EXTENSIONS],
	request: { params },
	responses: { ...ok("The cell's members document.", cellMembersResponse), ...NOT_FOUND, ...ERRORS },
});

export const cellMemberOfRoute = createRoute({
	method: "get",
	path: `${CELLS_PATH}/{slug}/member-of`,
	summary: "What a cell is a member of",
	description: "The DAO and the cells that one cell is a member of. A cell can be a member of any number of them.",
	tags: [TAGS.EXTENSIONS],
	request: { params },
	responses: { ...ok("Extension: what the cell is a member of.", cellMemberOfResponse), ...NOT_FOUND, ...ERRORS },
});

export const cellDocumentsRoute = createRoute({
	method: "get",
	path: `${CELLS_PATH}/{slug}/documents`,
	summary: "A cell's governance documents",
	description: "The documents in a cell's own governance repository, as Markdown.",
	tags: [TAGS.EXTENSIONS],
	request: { params },
	responses: {
		...ok("Extension: the cell's governance documents.", documentsResponse),
		404: { description: "No cell has this slug, the cell has no repository of its own, or the slug is malformed.", content: { "application/json": { schema: errorSchema } } },
		...ERRORS,
	},
});

interface CellRow {
	slug: string;
	repo: string;
	account: string;
	frontmatter: string;
	body: string;
}
interface AccountRow {
	account: string;
	is_safe: number | null;
	threshold: number | null;
	block: number | null;
	read_at: number | null;
	dao_uri: string | null;
	document: string | null;
	error: string | null;
	ens: string | null;
}
interface MemberRow {
	account: string;
	address: string;
	ens: string | null;
}
interface SignerRow {
	address: string;
	ens: string | null;
}
interface NameRow {
	name: string | null;
}

/** The rows cellsOf() builds the list from. */
export interface CellRows {
	cells: readonly CellRow[];
	accounts: readonly AccountRow[];
	members: readonly MemberRow[];
	signers: readonly SignerRow[];
	daoName: string | null;
}

/** The statements that read CellRows, for one D1 batch. */
export function cellStatements(db: D1Database): D1PreparedStatement[] {
	return [
		db.prepare("SELECT slug, repo, account, frontmatter, body FROM cells ORDER BY slug"),
		db.prepare(
			`SELECT a.account, a.is_safe, a.threshold, a.block, a.read_at, a.dao_uri, a.document, a.error, n.ens
			FROM cell_accounts a LEFT JOIN names n ON n.address = a.account`,
		),
		db.prepare("SELECT m.account, m.address, n.ens FROM cell_members m LEFT JOIN names n ON n.address = m.address ORDER BY m.account, m.address"),
		db
			.prepare(
				`SELECT m.address, n.ens FROM members m
				JOIN plugins p ON p.address = m.plugin AND p.slug = ?1 AND p.installed_block IS NOT NULL AND p.uninstalled_block IS NULL
				LEFT JOIN names n ON n.address = m.address ORDER BY m.address`,
			)
			.bind(CELL_BODY_SLUG),
		db.prepare("SELECT name FROM dao LIMIT 1"),
	];
}

/** CellRows from the results of cellStatements(), in order. */
export function cellRowsOf(results: readonly D1Result<unknown>[]): CellRows {
	const rows = <T>(index: number) => (results[index]?.results ?? []) as T[];
	return { cells: rows<CellRow>(0), accounts: rows<AccountRow>(1), members: rows<MemberRow>(2), signers: rows<SignerRow>(3), daoName: rows<NameRow>(4)[0]?.name ?? null };
}

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** The `error` of a cell: the last read's, or that there has been no read yet, with the reason when one failed. */
function errorOf(read: AccountRow | undefined): string | undefined {
	const error = present(read?.error);
	if (read !== undefined && read.read_at !== null) return error;
	const never = "The account has not been read from Ethereum yet, so its members on chain are not known.";
	return error === undefined ? never : `${never} The last try failed: ${error}`;
}

type CellsEnv = Pick<Env, "PUBLIC_URL" | "GOVERNANCE_REPO">;

/** Every cell: the ones with a file by slug, then the detected ones by address. */
export function cellsOf(rows: CellRows, env: CellsEnv): CellEntry[] {
	const accounts = new Map(rows.accounts.map((row) => [row.account, row]));
	const signers = new Map(rows.signers.map((row) => [row.address, row]));
	const withFile = new Set(rows.cells.map((cell) => cell.account));
	const uri = (slug: string) => absolute(env.PUBLIC_URL, `${CELLS_PATH}/${slug}`);

	const cells = [
		...rows.cells.map((cell) => ({ slug: cell.slug, repo: cell.repo, account: cell.account, data: JSON.parse(cell.frontmatter) as CellData, body: cell.body })),
		...rows.signers.filter(({ address }) => !withFile.has(address)).map(({ address }) => ({ slug: address, repo: null, account: address, data: null, body: "" })),
	].map(({ slug, repo, account, data, body }): Omit<CellEntry, "members" | "memberOf"> & { account: string; listed: string[] } => {
		const read = accounts.get(account);
		const address = getAddress(account);
		const ensName = present(read?.ens ?? signers.get(account)?.ens);
		const own = read?.document == null ? null : (JSON.parse(read.document) as { name: string; description?: string });
		const selfHosted = data?.hosting === "self" && own !== null;
		const state = data === null ? "detected" : selfHosted ? "self-hosted" : read?.dao_uri === uri(slug) ? "linked" : "set-up";
		return {
			account,
			listed: data?.members.cells ?? [],
			slug,
			id: caip10(account),
			address,
			ensName,
			state,
			source: read?.is_safe === 1 ? "safe" : undefined,
			threshold: read?.threshold ?? undefined,
			file: repo === null ? undefined : `https://github.com/${repo}/blob/main/cells/${slug}.md`,
			website: data?.website,
			avatar: data?.avatar,
			repository: data?.repo === undefined ? undefined : `https://github.com/${data.repo}`,
			readAt: read?.read_at ?? undefined,
			block: read?.block ?? undefined,
			error: errorOf(read),
			name: (selfHosted ? own.name : data?.title) ?? ensName ?? short(address),
			description: present(selfHosted ? (own.description ?? data?.description) : data?.description),
			about: present(body)?.trim(),
			daoURI: selfHosted ? data.daoURI : uri(slug),
		};
	});

	const byAccount = new Map(cells.map((cell) => [cell.account, cell]));
	const bySlug = new Map(cells.map((cell) => [cell.slug, cell]));
	const refOf = (cell: { slug: string; name: string; daoURI: string } | undefined): CellRef | undefined => (cell === undefined ? undefined : { slug: cell.slug, name: cell.name, daoURI: cell.daoURI });

	const membersOfCell = new Map(
		cells.map((cell) => {
			const members = new Map<string, CellMember>();
			for (const row of rows.members) {
				if (row.account !== cell.account) continue;
				members.set(row.address, { id: caip10(row.address), address: getAddress(row.address), ensName: present(row.ens), source: "safe", cell: refOf(byAccount.get(row.address)) });
			}
			// A cell the file lists that no longer exists is left out.
			for (const slug of cell.listed) {
				const member = bySlug.get(slug);
				if (member === undefined || member === cell || members.has(member.account)) continue;
				members.set(member.account, { id: member.id, address: member.address, ensName: member.ensName, source: "file", cell: refOf(member) });
			}
			return [cell.slug, [...members.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, member]) => member)] as const;
		}),
	);

	return cells.map(({ account, listed: _, ...cell }) => {
		const memberOf: MembershipOf[] = [];
		if (signers.has(account)) memberOf.push({ type: "DAO", name: present(rows.daoName), daoURI: absolute(env.PUBLIC_URL, daoRoute.path) });
		for (const other of cells) {
			if (membersOfCell.get(other.slug)?.some((member) => member.cell?.slug === cell.slug)) memberOf.push({ type: "Entity", name: other.name, slug: other.slug, daoURI: other.daoURI });
		}
		return { ...cell, members: membersOfCell.get(cell.slug) ?? [], memberOf };
	});
}

async function loadCells(c: Context<ApiEnv>): Promise<CellEntry[]> {
	const db = c.env.DB;
	c.header("Cache-Tag", CELLS_CACHE_TAG);
	return cellsOf(cellRowsOf(await db.batch(cellStatements(db))), c.env);
}

const findCell = async (c: Context<ApiEnv>, slug: string) => (await loadCells(c)).find((cell) => cell.slug === slug);

/** A malformed slug gets the JSON 404 before any D1 query. */
export function cellHook(result: { success: boolean }, c: Context<ApiEnv>) {
	return result.success ? undefined : c.json(errorBody("not_found"), 404);
}

export const cellsHandler: RouteHandler<typeof cellsRoute, ApiEnv> = async (c) => c.json({ "@context": CONTEXT, cells: await loadCells(c) }, 200);

const CELL_FILE_JSON_SCHEMA = zod.toJSONSchema(cellSchema) as Record<string, unknown>;

export const cellFileSchemaHandler: RouteHandler<typeof cellFileSchemaRoute, ApiEnv> = (c) => c.json(CELL_FILE_JSON_SCHEMA, 200);

export const cellHandler: RouteHandler<typeof cellRoute, ApiEnv> = async (c) => {
	const { slug } = c.req.valid("param");
	const cell = await findCell(c, slug);
	if (cell === undefined) return c.json(errorBody("not_found"), 404);
	const { name, description, about, members: _members, memberOf: _memberOf, daoURI: _daoURI, ...fields } = cell;
	const uri = (part: string) => absolute(c.env.PUBLIC_URL, `${CELLS_PATH}/${slug}/${part}`);
	return c.json(
		{
			"@context": DAO_CONTEXT,
			type: "Entity" as const,
			name,
			description,
			membersURI: uri("members"),
			memberOfURI: uri("member-of"),
			documentsURI: cell.repository === undefined ? undefined : uri("documents"),
			about,
			...fields,
		},
		200,
	);
};

export const cellMembersHandler: RouteHandler<typeof cellMembersRoute, ApiEnv> = async (c) => {
	const cell = await findCell(c, c.req.valid("param").slug);
	if (cell === undefined) return c.json(errorBody("not_found"), 404);
	return c.json({ "@context": CONTEXT, type: "Entity" as const, name: cell.name, members: cell.members }, 200);
};

export const cellMemberOfHandler: RouteHandler<typeof cellMemberOfRoute, ApiEnv> = async (c) => {
	const cell = await findCell(c, c.req.valid("param").slug);
	if (cell === undefined) return c.json(errorBody("not_found"), 404);
	return c.json({ "@context": CONTEXT, type: "Entity" as const, name: cell.name, memberOf: cell.memberOf }, 200);
};

export const cellDocumentsHandler: RouteHandler<typeof cellDocumentsRoute, ApiEnv> = async (c) => {
	const { slug } = c.req.valid("param");
	const db = c.env.DB;
	const [repository, rows] = await db.batch<{ repo: string; commit_sha: string | null } | DocumentRow>([
		db.prepare("SELECT repo, commit_sha FROM cell_repositories WHERE cell = ?1").bind(slug),
		db
			.prepare(
				`SELECT d.path, d.title, d.description, d.frontmatter, d.body FROM cell_documents d
				JOIN cell_repositories r ON r.repo = d.repo AND r.cell = ?1 ORDER BY d.path`,
			)
			.bind(slug),
	]);
	c.header("Cache-Tag", CELLS_CACHE_TAG);
	const head = repository?.results[0] as { repo: string; commit_sha: string | null } | undefined;
	if (head === undefined) return c.json(errorBody("not_found"), 404);
	return c.json(documentsOf((rows?.results ?? []) as DocumentRow[], head.commit_sha, head.repo), 200);
};
