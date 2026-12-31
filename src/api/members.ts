// GET /api/v1/members: the DAOIP-2 members document (docs/PLAN.md §6, route
// table and Compliance rules, "Extension fields: member"). One D1 batch: the
// DAO's name, the memberships with ENS names, then the cells, so a member that
// is a cell names it.
//
// One entry per address across all bodies, in address order. A body is a
// currently installed plugin, the same set /api/v1/bodies lists, so members of an
// uninstalled or never-installed plugin are not served. Each membership names
// its body by the plugin's CAIP-10 id, keeps the members.role verbatim
// (admin, signer or holder), carries weight, balance and delegate only for
// token holders, and its evidence is the log that started the membership.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { getAddress } from "viem";
import { type CellEntry, type CellRef, cellRefSchema, cellRowsOf, cellStatements, cellsOf } from "./cells";
import { CONTEXT, caip10 } from "./daoip2";
import { type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const membershipSchema = z
	.object({
		body: z.string().openapi({ description: "CAIP-10 id of the body (plugin), as in /api/v1/bodies." }),
		role: z.string().openapi({ description: "admin, signer or holder.", example: "signer" }),
		weight: z.string().optional().openapi({ description: "Token holders only: current voting power in token base units, as a decimal string." }),
		balance: z.string().optional().openapi({ description: "Token holders only: token balance in base units, as a decimal string." }),
		delegate: z.string().optional().openapi({ description: "Token holders only: the checksummed address their votes are delegated to; omitted if they have never delegated." }),
		evidence: z
			.object({
				tx: z.string().openapi({ description: "Transaction hash of the event that started the membership." }),
				logIndex: z.int().openapi({ description: "That event's log index in its block." }),
			})
			.openapi({ description: "The event that made the address a member." }),
	})
	.openapi("Membership");

export const memberSchema = z
	.object({
		id: z.string().openapi({ description: "CAIP-10 id, checksummed.", example: "eip155:1:0x0000000000000000000000000000000000000000" }),
		address: z.string().openapi({ description: "Extension: the checksummed address." }),
		ensName: z.string().optional().openapi({ description: "Extension: the primary ENS name; omitted when there is none." }),
		safe: z
			.object({
				owners: z.int().openapi({ description: "How many owners the Safe has.", example: 7 }),
				threshold: z.int().openapi({ description: "How many of them must sign.", example: 4 }),
			})
			.optional()
			.openapi({ description: "Extension: set when the address is a Safe, an account its owners share; omitted for any other account, and until the server has checked." }),
		memberships: z.array(membershipSchema).openapi({ description: "Extension: one entry for each body the address belongs to." }),
		cell: cellRefSchema.optional().openapi({ description: "Extension: the cell this address is the account of, as in /api/v1/cells; omitted when it is not a cell." }),
	})
	.openapi("Member");

export const membersResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		type: z.literal("DAO"),
		name: z.string().optional(),
		members: z.array(memberSchema),
	})
	.openapi("Members");

export type Membership = z.infer<typeof membershipSchema>;
export type Member = z.infer<typeof memberSchema>;
export type MembersResponse = z.infer<typeof membersResponse>;

export const membersRoute = createRoute({
	method: "get",
	path: "/api/v1/members",
	summary: "Members",
	description: "Everyone who belongs to a governance body, with their roles, voting power and delegations.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The members document. Each address appears once, with one membership for each body it belongs to.", headers: okHeaders, content: { "application/json": { schema: membersResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** The row of MEMBERS_HEAD_QUERY. */
export interface MembersHeadRow {
	name: string | null;
}

/** A row of MEMBERSHIPS_QUERY. */
export interface MembershipRow {
	address: string;
	plugin: string;
	role: string;
	weight: string | null;
	balance: string | null;
	delegate: string | null;
	since_tx: string;
	since_log_index: number;
	ens: string | null;
	safe_owners: number | null;
	safe_threshold: number | null;
}

export const MEMBERS_HEAD_QUERY = "SELECT name FROM dao LIMIT 1";

/** Memberships in installed plugins, by address then prepare order, each with the address's ENS name and, for a Safe, its owners and threshold. */
export const MEMBERSHIPS_QUERY = `SELECT m.address, m.plugin, m.role, m.weight, m.balance, m.delegate, m.since_tx, m.since_log_index, n.ens, n.safe_owners, n.safe_threshold
FROM members m
JOIN plugins p ON p.address = m.plugin AND p.installed_block IS NOT NULL AND p.uninstalled_block IS NULL
LEFT JOIN names n ON n.address = lower(m.address)
ORDER BY lower(m.address), p.rowid`;

/** The owners and threshold of a member that is a Safe. */
function safeOf({ safe_owners: owners, safe_threshold: threshold }: MembershipRow): Member["safe"] {
	return owners !== null && threshold !== null ? { owners, threshold } : undefined;
}

/** One membership as served. weight, balance and delegate are omitted when null (admins and signers). */
export function membershipOf(row: MembershipRow): Membership {
	const delegate = present(row.delegate);
	return {
		body: caip10(row.plugin),
		role: row.role,
		weight: present(row.weight),
		balance: present(row.balance),
		delegate: delegate === undefined ? undefined : getAddress(delegate),
		evidence: { tx: row.since_tx, logIndex: row.since_log_index },
	};
}

/** The members document from the two queries' rows and the cells. Rows must be grouped by address (MEMBERSHIPS_QUERY order). */
export function membersOf(head: MembersHeadRow | null, rows: readonly MembershipRow[], cells: readonly CellEntry[]): MembersResponse {
	const cellByAddress = new Map(cells.map(({ address, slug, name, daoURI }): [string, CellRef] => [address, { slug, name, daoURI }]));
	const members: Member[] = [];
	const byAddress = new Map<string, Member>();
	for (const row of rows) {
		const key = row.address.toLowerCase();
		let member = byAddress.get(key);
		if (member === undefined) {
			const address = getAddress(key);
			member = { id: caip10(address), address, ensName: present(row.ens), safe: safeOf(row), memberships: [], cell: cellByAddress.get(address) };
			byAddress.set(key, member);
			members.push(member);
		}
		member.memberships.push(membershipOf(row));
	}
	return { "@context": CONTEXT, type: "DAO", name: present(head?.name), members };
}

export const membersHandler: RouteHandler<typeof membersRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [head, rows, ...cells] = await db.batch<unknown>([db.prepare(MEMBERS_HEAD_QUERY), db.prepare(MEMBERSHIPS_QUERY), ...cellStatements(db)]);
	return c.json(
		membersOf(((head?.results ?? [])[0] as MembersHeadRow | undefined) ?? null, (rows?.results ?? []) as MembershipRow[], cellsOf(cellRowsOf(cells), c.env)),
		200,
	);
};
