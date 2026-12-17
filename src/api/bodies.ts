// GET /api/v1/bodies: the bodies extension document (docs/PLAN.md §6, route
// table and Compliance rules, "Extension fields: body"). Two D1 queries in
// one batch: the installed plugins, then the permissions.
//
// A body is a currently installed plugin (installed_block set, not
// uninstalled), in prepare order: the same set /api/v1/contracts lists. Its
// permissions are the current grants whose `where` or `who` is the plugin or
// one of its helpers, in (where, who, permissionId) order. A grant between two
// bodies appears under both. Each permission carries its evidence (the
// Granted log in force), and ANY_ADDR is emitted as the literal "ANY_ADDR".

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { type Hex, keccak256, toBytes } from "viem";
import { ANY_ADDR } from "../sync/permissions";
import { pluginDescription, pluginLabel } from "./contracts";
import { CONTEXT, caip10 } from "./daoip2";
import { type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

/** How ANY_ADDR (OSx's "anyone") is written in place of an id. */
export const ANY_ADDR_ID = "ANY_ADDR" as const;

/**
 * The OSx permission ids by name, for the `permission` field. An id not in
 * this list is served with its hash only.
 */
export const PERMISSION_NAMES: ReadonlyMap<Hex, string> = new Map(
	[
		"ROOT_PERMISSION",
		"EXECUTE_PERMISSION",
		"UPGRADE_DAO_PERMISSION",
		"SET_METADATA_PERMISSION",
		"SET_TRUSTED_FORWARDER_PERMISSION",
		"REGISTER_STANDARD_CALLBACK_PERMISSION",
		"VALIDATE_SIGNATURE_PERMISSION",
		"SET_SIGNATURE_VALIDATOR_PERMISSION",
		"EXECUTE_PROPOSAL_PERMISSION",
		"CREATE_PROPOSAL_PERMISSION",
		"UPDATE_MULTISIG_SETTINGS_PERMISSION",
		"UPDATE_VOTING_SETTINGS_PERMISSION",
		"UPDATE_ADDRESSES_PERMISSION",
		"UPGRADE_PLUGIN_PERMISSION",
		"SET_TARGET_CONFIG_PERMISSION",
		"MINT_PERMISSION",
		"MANAGE_SELECTORS_PERMISSION",
		"APPLY_INSTALLATION_PERMISSION",
		"APPLY_UPDATE_PERMISSION",
		"APPLY_UNINSTALLATION_PERMISSION",
	].map((name) => [keccak256(toBytes(name)), name]),
);

/** The permission's OSx name, or undefined when the id is not a known one. */
export function permissionName(permissionId: string): string | undefined {
	return PERMISSION_NAMES.get(permissionId.toLowerCase() as Hex);
}

/** A permission party: a CAIP-10 id, or "ANY_ADDR". */
export function partyId(address: string): string {
	return address.toLowerCase() === ANY_ADDR ? ANY_ADDR_ID : caip10(address);
}

const party = z.string().openapi({ description: 'CAIP-10 id, checksummed, or "ANY_ADDR" for a grant to (or on) anyone.' });

export const conditionStateSchema = z
	.object({
		selectors: z.array(
			z.object({
				where: party,
				selector: z.string().openapi({ example: "0xee57e36f" }),
				function: z.string().optional().openapi({ description: "The function name; omitted when the server does not know the function.", example: "setMetadata" }),
			}),
		),
		nativeTransfers: z.array(party).openapi({ description: "Addresses the condition allows to receive ETH." }),
	})
	.openapi("ConditionState", { description: "The calls the condition currently allows, read from its own events." });

export const permissionSchema = z
	.object({
		permission: z.string().optional().openapi({ description: "The OSx permission name; omitted when the id is not a known one.", example: "EXECUTE_PERMISSION" }),
		permissionId: z.string().openapi({ description: "keccak256 of the permission name." }),
		where: party,
		who: party,
		condition: z
			.object({
				id: z.string().openapi({ description: "CAIP-10 id of the condition contract." }),
				state: conditionStateSchema
					.optional()
					.openapi({ description: "Omitted when the server does not track the condition's rules, as for a plugin's own helper condition." }),
			})
			.optional()
			.openapi({ description: "The contract that limits this permission; omitted when there is none." }),
		evidence: z
			.object({
				tx: z.string().openapi({ description: "The Granted log's transaction hash." }),
				logIndex: z.int().openapi({ description: "The Granted log's index in its block." }),
			})
			.openapi({ description: "The Granted event that gave this permission." }),
	})
	.openapi("Permission");

export const bodySchema = z
	.object({
		id: z.string().openapi({ description: "CAIP-10 id of the plugin, checksummed." }),
		name: z.string(),
		description: z.string(),
		kind: z.string().openapi({ description: "admin, multisig or tokenVoting; unknown for a plugin type the server does not recognize." }),
		build: z.string().optional().openapi({ example: "1.3" }),
		slug: z.string().optional(),
		supported: z.boolean().openapi({ description: "False when the server cannot read this plugin version. Its settings and members are then not tracked." }),
		installedBlock: z.int(),
		helpers: z.array(z.string()).openapi({ description: "CAIP-10 ids of the plugin's helper contracts, in install order. For token voting, these are its voting power condition and then its governance token." }),
		settings: z.record(z.string(), z.unknown()).optional().openapi({ description: "The plugin's current settings, from its settings events." }),
		permissions: z.array(permissionSchema).openapi({ description: "Current permission grants where the plugin or one of its helpers is the grantee (who) or the target (where)." }),
	})
	.openapi("Body");

export const bodiesResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		bodies: z.array(bodySchema),
	})
	.openapi("Bodies");

export type ConditionStateDocument = z.infer<typeof conditionStateSchema>;
export type Body = z.infer<typeof bodySchema>;
export type BodyPermission = z.infer<typeof permissionSchema>;
export type BodiesResponse = z.infer<typeof bodiesResponse>;

export const bodiesRoute = createRoute({
	method: "get",
	path: "/api/v1/bodies",
	summary: "Governance bodies",
	description: "Each governance body (an Aragon plugin installed on the DAO) with its settings and the permissions granted to it or on it.",
	tags: [TAGS.EXTENSIONS],
	responses: {
		200: { description: "Extension: the governance bodies.", headers: okHeaders, content: { "application/json": { schema: bodiesResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** A row of BODIES_QUERY: an installed plugin (GOVERNANCE_QUERY also gives one all-null row when none is). */
export interface BodyRow {
	address: string | null;
	kind: string | null;
	build: string | null;
	slug: string | null;
	name: string | null;
	settings: string | null;
	supported: number | null;
	installed_block: number | null;
	helpers: string | null;
}

export interface PermissionQueryRow {
	where_addr: string;
	who_addr: string;
	permission_id: string;
	condition_addr: string | null;
	condition_state: string | null;
	granted_tx: string;
	granted_log_index: number;
}

function parseJson(text: string | null): unknown {
	if (text === null) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function helpersOf(text: string | null): string[] {
	const parsed = parseJson(text);
	return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === "string").map((a) => a.toLowerCase()) : [];
}

/** condition_state JSON (src/sync/permissions.ts ConditionState) as served; undefined when not tracked. */
function conditionStateOf(text: string | null): ConditionStateDocument | undefined {
	const parsed = parseJson(text);
	if (!isObject(parsed)) return undefined;
	const selectors = Array.isArray(parsed.selectors) ? parsed.selectors.filter(isObject) : [];
	const native = Array.isArray(parsed.nativeTransfers) ? parsed.nativeTransfers.filter((a): a is string => typeof a === "string") : [];
	return {
		selectors: selectors.map((s) => ({
			where: partyId(String(s.where)),
			selector: String(s.selector),
			function: typeof s.function === "string" ? present(s.function) : undefined,
		})),
		nativeTransfers: native.map(partyId),
	};
}

/** One permission row as served. */
export function permissionOf(row: PermissionQueryRow): BodyPermission {
	return {
		permission: permissionName(row.permission_id),
		permissionId: row.permission_id,
		where: partyId(row.where_addr),
		who: partyId(row.who_addr),
		condition:
			row.condition_addr === null ? undefined : { id: caip10(row.condition_addr), state: conditionStateOf(row.condition_state) },
		evidence: { tx: row.granted_tx, logIndex: row.granted_log_index },
	};
}

/** The bodies document from the two queries' rows. */
export function bodiesOf(rows: readonly BodyRow[], permissions: readonly PermissionQueryRow[]): BodiesResponse {
	const bodies: Body[] = [];
	for (const row of rows) {
		if (row.address === null || row.installed_block === null) continue;
		const address = row.address.toLowerCase();
		const helpers = helpersOf(row.helpers);
		const own = new Set([address, ...helpers]);
		const settings = parseJson(row.settings);
		const label = { address, kind: row.kind, build: row.build, slug: row.slug, name: row.name };
		bodies.push({
			id: caip10(address),
			name: pluginLabel(label),
			description: pluginDescription(label),
			kind: row.kind ?? "unknown",
			build: present(row.build),
			slug: present(row.slug),
			supported: row.supported === 1,
			installedBlock: row.installed_block,
			helpers: helpers.map((h) => caip10(h)),
			settings: isObject(settings) ? settings : undefined,
			permissions: permissions
				.filter((p) => own.has(p.where_addr.toLowerCase()) || own.has(p.who_addr.toLowerCase()))
				.map(permissionOf),
		});
	}
	return { "@context": CONTEXT, bodies };
}

/** The installed plugins in prepare order. */
export const BODIES_QUERY = `SELECT p.address, p.kind, p.build, p.slug, p.name, p.settings, p.supported, p.installed_block, p.helpers
FROM plugins p WHERE p.installed_block IS NOT NULL AND p.uninstalled_block IS NULL
ORDER BY p.rowid`;

export const PERMISSIONS_QUERY = `SELECT where_addr, who_addr, permission_id, condition_addr, condition_state, granted_tx, granted_log_index
FROM permissions ORDER BY where_addr, who_addr, permission_id`;

export const bodiesHandler: RouteHandler<typeof bodiesRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [bodies, permissions] = await db.batch<BodyRow | PermissionQueryRow>([db.prepare(BODIES_QUERY), db.prepare(PERMISSIONS_QUERY)]);
	return c.json(bodiesOf((bodies?.results ?? []) as BodyRow[], (permissions?.results ?? []) as PermissionQueryRow[]), 200);
};
