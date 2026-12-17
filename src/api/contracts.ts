// GET /api/v1/contracts: the contracts document (docs/PLAN.md §6). Two D1
// queries in one batch. Listed: the DAO, every installed plugin, their
// helpers (the token) and the condition contracts of current grants. Not the
// PluginSetupProcessor, which is Aragon's.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { getAddress } from "viem";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "../sync/dao";
import { SUPPORTED_BUILDS } from "../sync/discovery";
import { CONTEXT, caip10 } from "./daoip2";
import { type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const contractSchema = z
	.object({
		id: z.string().openapi({ description: "CAIP-10, checksummed.", example: "eip155:1:0x652bFD63FE50Ea2F6D0163A7fAf1E8F21C2870Cd" }),
		name: z.string().optional(),
		description: z.string().optional(),
	})
	.openapi("Contract");

export const contractsResponse = z
	.object({
		"@context": z.literal(CONTEXT),
		contracts: z.array(contractSchema),
	})
	.openapi("Contracts");

export type ContractEntry = z.infer<typeof contractSchema>;
export type ContractsResponse = z.infer<typeof contractsResponse>;

export const contractsRoute = createRoute({
	method: "get",
	path: "/api/v1/contracts",
	summary: "Contracts",
	description: "The DAO's contracts: the DAO itself, each installed plugin and its helper contracts, and the condition contracts that limit its permissions.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: { description: "The contracts document.", headers: okHeaders, content: { "application/json": { schema: contractsResponse } } },
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

interface HeadRow {
	dao_name: string | null;
}

/** An installed plugin (role 'plugin') or a condition contract (role 'condition'). */
export interface ContractRow {
	role: "plugin" | "condition";
	address: string;
	kind: string | null;
	build: string | null;
	slug: string | null;
	name: string | null;
	/** JSON array of lowercase addresses; null for a condition. */
	helpers: string | null;
}

/** The plugin columns pluginLabel() and pluginDescription() read. */
export type PluginLabelRow = Pick<ContractRow, "address" | "kind" | "build" | "slug" | "name">;

const KIND_LABELS: Record<string, string> = {
	admin: "Admin",
	multisig: "Multisig",
	tokenVoting: "Token voting",
};

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** The plugin's display name: its metadata name, else its slug, else its kind and short address. */
export function pluginLabel(row: PluginLabelRow): string {
	return present(row.name) ?? present(row.slug) ?? `${KIND_LABELS[row.kind ?? ""] ?? "Unknown"} plugin ${short(row.address)}`;
}

export function pluginDescription(row: PluginLabelRow): string {
	const kind = KIND_LABELS[row.kind ?? ""];
	const what = kind ? `Aragon ${kind} plugin` : "Aragon plugin of an unsupported repository";
	const build = present(row.build) ? ` ${row.build}` : "";
	return `${what}${build}.`;
}

/** Whether helper `index` of a plugin of `kind` is its governance token. */
export function isTokenHelper(kind: string | null, index: number): boolean {
	return SUPPORTED_BUILDS.find((b) => b.kind === kind)?.tokenHelper === index;
}

/** A helper's display name: "<plugin label> token" for the token, else "<plugin label> helper <index>". */
export function helperLabel(plugin: PluginLabelRow, index: number): string {
	const label = pluginLabel(plugin);
	return isTokenHelper(plugin.kind, index) ? `${label} token` : `${label} helper ${index}`;
}

function helperEntry(plugin: ContractRow, index: number, address: string): ContractEntry {
	const of = `plugin ${getAddress(plugin.address)} (${pluginLabel(plugin)})`;
	if (isTokenHelper(plugin.kind, index)) {
		return { id: caip10(address), name: helperLabel(plugin, index), description: `Governance token (ERC-20 with votes) of ${of}.` };
	}
	return { id: caip10(address), name: helperLabel(plugin, index), description: `Helper contract ${index} installed with ${of}.` };
}

function helpersOf(row: ContractRow): string[] {
	try {
		const parsed: unknown = JSON.parse(row.helpers ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === "string") : [];
	} catch {
		return [];
	}
}

/** The contracts list: the DAO, then each plugin followed by its helpers, then conditions; each address once. */
export function contractsOf(head: HeadRow | null, rows: readonly ContractRow[]): ContractsResponse {
	const seen = new Set<string>([PLUGIN_SETUP_PROCESSOR_ADDRESS]);
	const contracts: ContractEntry[] = [];
	const add = (address: string, entry: () => ContractEntry) => {
		const key = address.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		contracts.push(entry());
	};

	add(DAO_ADDRESS, () => ({
		id: caip10(DAO_ADDRESS),
		name: present(head?.dao_name) ?? "DAO",
		description: "Aragon OSx DAO: holds the treasury and the permissions, and executes proposals.",
	}));
	for (const row of rows) {
		if (row.role !== "plugin") continue;
		add(row.address, () => ({ id: caip10(row.address), name: pluginLabel(row), description: pluginDescription(row) }));
		helpersOf(row).forEach((helper, index) => add(helper, () => helperEntry(row, index, helper)));
	}
	for (const row of rows) {
		if (row.role !== "condition") continue;
		add(row.address, () => ({ id: caip10(row.address), name: "Permission condition", description: "Condition contract that limits a permission the DAO granted." }));
	}
	return { "@context": CONTEXT, contracts };
}

const HEAD_QUERY = "SELECT name AS dao_name FROM dao LIMIT 1";

/** Installed plugins in prepare order, then the distinct conditions of current grants. */
const CONTRACTS_QUERY = `
SELECT 0 AS rank, rowid AS ord, 'plugin' AS role, address, kind, build, slug, name, helpers
FROM plugins WHERE installed_block IS NOT NULL AND uninstalled_block IS NULL
UNION ALL
SELECT 1, 0, 'condition', condition_addr, NULL, NULL, NULL, NULL, NULL
FROM permissions WHERE condition_addr IS NOT NULL GROUP BY condition_addr
ORDER BY rank, ord, address`;

export const contractsHandler: RouteHandler<typeof contractsRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [head, rows] = await db.batch<HeadRow | ContractRow>([db.prepare(HEAD_QUERY), db.prepare(CONTRACTS_QUERY)]);
	return c.json(contractsOf((head?.results[0] as HeadRow | undefined) ?? null, (rows?.results ?? []) as ContractRow[]), 200);
};
