// GET /api/v1/governance.md: the governance document (docs/PLAN.md §6, route
// table and Compliance rules, "Governance document"; R1). It starts with the
// governance repository's GOVERNANCE.md, as ingestDocuments() last loaded it,
// then adds Markdown built from the same body data as /api/v1/bodies
// (bodiesOf): each body with its settings, members count and permissions in
// plain language, including grants to anyone and what each condition currently
// allows; then the grants that involve no body (the DAO's own). Without a
// loaded GOVERNANCE.md it has its own title and ends with links to the
// agreements and policies on the site. Three D1 statements in one batch.
//
// Responses carry `Cache-Tag: documents`, so a documents load that changes
// GOVERNANCE.md drops the cached copies.

import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { formatUnits, getAddress } from "viem";
import { GOVERNANCE_DOCUMENT_PATH } from "../documents/archive";
import { DOCUMENTS_CACHE_TAG } from "../documents/ingest";
import { DAO_ADDRESS } from "../sync/dao";
import { ANY_ADDR_ID, type Body, type BodyPermission, type BodyRow, bodiesOf, PERMISSIONS_QUERY, type PermissionQueryRow, permissionOf, partyId } from "./bodies";
import { helperLabel } from "./contracts";
import { absolute, type ApiEnv, errorSchema, okHeaders, present, SHARED_RESPONSES } from "./http";
import { TAGS } from "./openapi";

export const MARKDOWN_CONTENT_TYPE = "text/markdown; charset=utf-8";

/** Paths of the site's agreement and policy index pages, under SITE_URL. */
export const SITE_LINKS = {
	agreements: "/agreements/",
	policies: "/policies/",
} as const;

/** GovernanceERC20 is an OpenZeppelin ERC-20 with the default 18 decimals. */
export const TOKEN_DECIMALS = 18;

/** Aragon's ratio base: 10^6 is 100%. */
const RATIO_BASE = 1_000_000;

export const governanceRoute = createRoute({
	method: "get",
	path: "/api/v1/governance.md",
	summary: "Governance overview",
	description: "SuperBenefit's GOVERNANCE.md, followed by a plain-language list of what each governance body can do on chain, as one Markdown document.",
	tags: [TAGS.DAOIP2],
	responses: {
		200: {
			description:
				"The governanceURI document. The list of who can do what is built from the same data as /api/v1/bodies.",
			headers: okHeaders,
			content: { "text/markdown": { schema: z.string() } },
		},
		500: { description: "The server could not read its data.", content: { "application/json": { schema: errorSchema } } },
		...SHARED_RESPONSES,
	},
});

/** A row of GOVERNANCE_QUERY: BODIES_QUERY's columns plus the DAO's name and the plugin's members count. */
export interface GovernanceRow extends BodyRow {
	dao_name: string | null;
	member_count: number | null;
}

/** The installed plugins in prepare order with their members count; one all-null plugin row when none is installed. */
export const GOVERNANCE_QUERY = `SELECT d.name AS dao_name, p.address, p.kind, p.build, p.slug, p.name, p.settings, p.supported, p.installed_block, p.helpers,
(SELECT count(*) FROM members m WHERE m.plugin = p.address) AS member_count
FROM (SELECT 1)
LEFT JOIN dao d ON 1
LEFT JOIN plugins p ON p.installed_block IS NOT NULL AND p.uninstalled_block IS NULL
ORDER BY p.rowid`;

/** What the permission lets its holder do, with `where` already described. Keyed by OSx name. */
const ACTIONS: Record<string, (where: string) => string> = {
	ROOT_PERMISSION: (w) => `grant and revoke any permission on ${w}`,
	EXECUTE_PERMISSION: (w) => `execute any action as ${w}`,
	UPGRADE_DAO_PERMISSION: (w) => `upgrade ${w}`,
	SET_METADATA_PERMISSION: (w) => `change the metadata of ${w}`,
	SET_TRUSTED_FORWARDER_PERMISSION: (w) => `set the trusted forwarder of ${w}`,
	REGISTER_STANDARD_CALLBACK_PERMISSION: (w) => `register standard callbacks on ${w}`,
	VALIDATE_SIGNATURE_PERMISSION: (w) => `validate signatures on behalf of ${w}`,
	SET_SIGNATURE_VALIDATOR_PERMISSION: (w) => `set the signature validator of ${w}`,
	EXECUTE_PROPOSAL_PERMISSION: (w) => `execute proposals of ${w} once they have passed`,
	CREATE_PROPOSAL_PERMISSION: (w) => `create proposals in ${w}`,
	UPDATE_MULTISIG_SETTINGS_PERMISSION: (w) => `change the multisig settings of ${w}`,
	UPDATE_VOTING_SETTINGS_PERMISSION: (w) => `change the voting settings of ${w}`,
	UPDATE_ADDRESSES_PERMISSION: (w) => `add and remove the signers of ${w}`,
	UPGRADE_PLUGIN_PERMISSION: (w) => `upgrade ${w}`,
	SET_TARGET_CONFIG_PERMISSION: (w) => `change where ${w} executes its proposals`,
	MINT_PERMISSION: (w) => `mint new tokens of ${w}`,
	MANAGE_SELECTORS_PERMISSION: (w) => `change which calls ${w} allows`,
	APPLY_INSTALLATION_PERMISSION: (w) => `install plugins through ${w}`,
	APPLY_UPDATE_PERMISSION: (w) => `update plugins through ${w}`,
	APPLY_UNINSTALLATION_PERMISSION: (w) => `uninstall plugins through ${w}`,
};

/** An Admin plugin's EXECUTE_PROPOSAL means its holder acts alone: no vote, no approvals. */
const adminExecute = (w: string) => `create and execute proposals through ${w} alone, with no vote`;

const VOTING_MODES: Record<string, string> = {
	"0": "standard (votes are final; execution after the vote ends)",
	"1": "early execution (a proposal can execute as soon as its outcome is certain)",
	"2": "vote replacement (voters can change their vote until the vote ends)",
};

const MEMBER_NOUNS: Record<string, [one: string, many: string]> = {
	admin: ["admin", "admins"],
	multisig: ["signer", "signers"],
	tokenVoting: ["token holder", "token holders"],
};

/** Escapes text from on-chain metadata so it renders as itself, on one line. */
export function escapeMarkdown(text: string): string {
	return text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|#~]/g, "\\$&");
}

const code = (text: string) => `\`${text}\``;
const addressOf = (caip: string) => caip.slice(caip.lastIndexOf(":") + 1);

/** A ratio in Aragon's 10^6 base as a percentage, e.g. "500000" -> "50%". */
export function percent(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
	const scaled = (BigInt(value) * 10_000n) / BigInt(RATIO_BASE); // hundredths of a percent
	const whole = scaled / 100n;
	const frac = (scaled % 100n).toString().padStart(2, "0").replace(/0+$/, "");
	return `${whole}${frac ? `.${frac}` : ""}%`;
}

/** A duration in seconds in days, hours and minutes, e.g. "1209600" -> "14 days". */
export function duration(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
	let s = Number(value);
	const parts: string[] = [];
	for (const [unit, size] of [
		["day", 86_400],
		["hour", 3_600],
		["minute", 60],
		["second", 1],
	] as const) {
		const n = Math.floor(s / size);
		s -= n * size;
		if (n > 0) parts.push(`${n} ${unit}${n === 1 ? "" : "s"}`);
	}
	return parts.length === 0 ? "0 seconds" : parts.join(" ");
}

/** A token amount in base units as whole tokens with thousands separators. */
export function tokens(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
	const [whole, frac] = formatUnits(BigInt(value), TOKEN_DECIMALS).split(".");
	return `${(whole ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
}

/** Display names of every address the document mentions, keyed by party id (CAIP-10 or ANY_ADDR). */
function labels(bodies: readonly Body[], daoName: string): Map<string, string> {
	const map = new Map<string, string>([[partyId(DAO_ADDRESS), `the DAO (${escapeMarkdown(daoName)})`]]);
	for (const body of bodies) {
		map.set(body.id, `**${escapeMarkdown(body.name)}**`);
		const row = { address: addressOf(body.id), kind: body.kind, build: body.build ?? null, slug: body.slug ?? null, name: body.name };
		body.helpers.forEach((helper, index) => map.set(helper, `**${escapeMarkdown(helperLabel(row, index))}**`));
	}
	return map;
}

function describeParty(id: string, names: ReadonlyMap<string, string>, role: "who" | "where"): string {
	if (id === ANY_ADDR_ID) return role === "who" ? "Anyone" : "any contract";
	return names.get(id) ?? code(addressOf(id));
}

function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a condition currently allows, in words; the condition id is named by its caller. */
function conditionText(condition: NonNullable<BodyPermission["condition"]>, names: ReadonlyMap<string, string>): string {
	const id = code(addressOf(condition.id));
	if (!condition.state) return `, if condition ${id} allows it (the plugin's own check; its rules are not tracked here)`;
	const allowed = [
		...condition.state.selectors.map((s) => `calling ${code(s.function ?? s.selector)} on ${describeParty(s.where, names, "where")}`),
		...condition.state.nativeTransfers.map((t) => `sending ETH to ${describeParty(t, names, "where")}`),
	];
	if (allowed.length === 0) return `, but condition ${id} currently allows nothing`;
	return `, but only what condition ${id} currently allows: ${allowed.join("; ")}`;
}

/** One permission as a sentence: "<who> can <action>[, condition]. (`NAME`)". */
export function permissionSentence(p: BodyPermission, names: ReadonlyMap<string, string>, kinds: ReadonlyMap<string, string>): string {
	const who = describeParty(p.who, names, "who");
	const where = describeParty(p.where, names, "where");
	const phrase = p.permission === "EXECUTE_PROPOSAL_PERMISSION" && kinds.get(p.where) === "admin" ? adminExecute : p.permission ? ACTIONS[p.permission] : undefined;
	const action = phrase ? phrase(where) : `use permission ${code(p.permissionId)} on ${where}`;
	const condition = p.condition ? conditionText(p.condition, names) : "";
	const id = p.permission ?? p.permissionId;
	return `${capitalize(who)} can ${action}${condition}. (${code(id)})`;
}

/** The body's settings as list items, in plain language; unknown keys are listed as stored. */
export function settingsLines(body: Body, memberCount: number, names: ReadonlyMap<string, string>): string[] {
	const settings: Record<string, unknown> = { ...(body.settings ?? {}) };
	const lines: string[] = [];
	const take = (key: string): unknown => {
		const value = settings[key];
		delete settings[key];
		return value;
	};
	const [one, many] = MEMBER_NOUNS[body.kind] ?? ["member", "members"];
	const plural = (n: number | string) => (String(n) === "1" ? one : many);

	if (body.kind === "multisig") {
		const min = take("minApprovals");
		lines.push(`Approvals needed: **${String(min ?? "unknown")}** of **${memberCount}** ${plural(memberCount)}.`);
		const onlyListed = take("onlyListed");
		if (onlyListed === true) lines.push(`Only its ${many} can create proposals.`);
		else if (onlyListed === false) lines.push("Anyone can create proposals.");
	} else if (body.kind === "tokenVoting") {
		lines.push(`Members: **${memberCount}** ${plural(memberCount)} (voting power is delegated votes).`);
		const mode = take("votingMode");
		if (mode !== undefined) lines.push(`Voting mode: ${VOTING_MODES[String(mode)] ?? code(String(mode))}.`);
		const support = percent(take("supportThreshold"));
		if (support) lines.push(`Support threshold: more than **${support}** of the votes cast (excluding abstentions) must be Yes.`);
		const participation = percent(take("minParticipation"));
		if (participation) lines.push(`Minimum participation: **${participation}** of the voting power must vote.`);
		const approval = percent(take("minApprovals"));
		if (approval) lines.push(`Minimum approval: **${approval}** of the voting power must vote Yes.`);
		const minDuration = duration(take("minDuration"));
		if (minDuration) lines.push(`Minimum voting period: **${minDuration}**.`);
		const power = tokens(take("minProposerVotingPower"));
		if (power) lines.push(`Voting power needed to create a proposal: **${power}** tokens.`);
	} else if (body.kind === "admin") {
		lines.push(`Members: **${memberCount}** ${plural(memberCount)}. Each admin executes proposals alone, with no vote.`);
	} else {
		lines.push(`Members: **${memberCount}** ${plural(memberCount)}.`);
	}

	const target = take("targetConfig");
	if (target && typeof target === "object") {
		const t = target as Record<string, unknown>;
		const address = typeof t.target === "string" ? t.target.toLowerCase() : "";
		const to = /^0x0{40}$/.test(address) || address === "" ? partyId(DAO_ADDRESS) : partyId(address);
		const how = t.operation === "1" ? "delegatecall" : "call";
		lines.push(`Proposals execute through ${describeParty(to, names, "where")} (${how}).`);
	}
	for (const [key, value] of Object.entries(settings)) lines.push(`${code(key)}: ${code(JSON.stringify(value))}`);
	return lines;
}

export interface GovernanceInput {
	daoName: string | undefined;
	bodies: readonly Body[];
	/** Members count per body id (CAIP-10). */
	memberCounts: ReadonlyMap<string, number>;
	/** Every current grant, already in the /api/v1/bodies encoding. */
	permissions: readonly BodyPermission[];
}

/** GOVERNANCE.md from the documents table: its title and the Markdown after its front matter. */
export interface WrittenGovernance {
	title: string;
	body: string;
}

/** The loaded GOVERNANCE.md, if any. */
export const WRITTEN_GOVERNANCE_QUERY = "SELECT title, body FROM documents WHERE path = ?1";

const key = (p: BodyPermission) => `${p.where} ${p.who} ${p.permissionId}`;

/**
 * The governance document. Pure: the handler reads D1 and passes the rows' data here.
 * With `written` (the repository's GOVERNANCE.md), the document is that file,
 * then the on-chain bodies and permissions under a heading of their own.
 */
export function governanceMarkdown(input: GovernanceInput, env: Pick<Env, "PUBLIC_URL" | "SITE_URL">, written: WrittenGovernance | null = null): string {
	const daoName = input.daoName ?? "DAO";
	const names = labels(input.bodies, daoName);
	const kinds = new Map(input.bodies.map((b) => [b.id, b.kind]));
	const out: string[] = [];
	const generated = `generated from the same data as the [bodies document](${absolute(env.PUBLIC_URL, "/api/v1/bodies")}), which also gives each grant's evidence`;

	if (written) {
		out.push(`# ${escapeMarkdown(written.title)}`, "", written.body.trim(), "");
		out.push("## Current bodies and permissions on chain", "");
		out.push(
			`Who can do what in the DAO ${code(getAddress(DAO_ADDRESS))} on Ethereum mainnet, as the contracts set it now. This part is ${generated}, and it is updated every time the server reads the chain.`,
			"",
		);
	} else {
		out.push(`# ${escapeMarkdown(daoName)} governance`, "");
		out.push(`Who can do what in the DAO ${code(getAddress(DAO_ADDRESS))} on Ethereum mainnet.`, "");
		out.push(`This document is ${generated}.`, "");
		out.push("## Bodies", "");
	}
	if (input.bodies.length === 0) out.push("No governance body is installed.", "");
	const listed = new Set<string>();
	for (const body of input.bodies) {
		const slug = body.slug && body.slug !== body.name ? ` (${escapeMarkdown(body.slug)})` : "";
		out.push(`### ${escapeMarkdown(body.name)}${slug}`, "");
		out.push(`${body.description} Contract ${code(addressOf(body.id))}, installed at block ${body.installedBlock}.`, "");
		if (!body.supported) {
			out.push("The server cannot read this plugin's build, so its settings and members are not tracked.", "");
		} else {
			out.push("Settings:", "", ...settingsLines(body, input.memberCounts.get(body.id) ?? 0, names).map((l) => `- ${l}`), "");
		}
		if (body.permissions.length === 0) {
			out.push("Permissions: none.", "");
		} else {
			out.push("Permissions:", "", ...body.permissions.map((p) => `- ${permissionSentence(p, names, kinds)}`), "");
		}
		for (const p of body.permissions) listed.add(key(p));
	}

	const others = input.permissions.filter((p) => !listed.has(key(p)));
	if (others.length > 0) {
		out.push("## Other permissions", "", "Grants that involve no body: the DAO's permissions on itself and on condition contracts.", "");
		out.push(...others.map((p) => `- ${permissionSentence(p, names, kinds)}`), "");
	}

	if (!written) {
		out.push("## Agreements and policies", "");
		out.push(`- [Agreements](${absolute(env.SITE_URL, SITE_LINKS.agreements)})`);
		out.push(`- [Policies](${absolute(env.SITE_URL, SITE_LINKS.policies)})`, "");
	}
	return out.join("\n");
}

/** The document from the three statements' rows. */
export function governanceOf(
	rows: readonly GovernanceRow[],
	permissionRows: readonly PermissionQueryRow[],
	env: Pick<Env, "PUBLIC_URL" | "SITE_URL">,
	written: WrittenGovernance | null = null,
): string {
	const doc = bodiesOf(rows, permissionRows);
	const memberCounts = new Map<string, number>();
	for (const row of rows) {
		if (row.address !== null) memberCounts.set(partyId(row.address), row.member_count ?? 0);
	}
	return governanceMarkdown(
		{
			daoName: present(rows[0]?.dao_name),
			bodies: doc.bodies,
			memberCounts,
			permissions: permissionRows.map(permissionOf),
		},
		env,
		written,
	);
}

export const governanceHandler: RouteHandler<typeof governanceRoute, ApiEnv> = async (c) => {
	const db = c.env.DB;
	const [bodies, permissions, written] = await db.batch<GovernanceRow | PermissionQueryRow | WrittenGovernance>([
		db.prepare(GOVERNANCE_QUERY),
		db.prepare(PERMISSIONS_QUERY),
		db.prepare(WRITTEN_GOVERNANCE_QUERY).bind(GOVERNANCE_DOCUMENT_PATH),
	]);
	const markdown = governanceOf(
		(bodies?.results ?? []) as GovernanceRow[],
		(permissions?.results ?? []) as PermissionQueryRow[],
		c.env,
		((written?.results ?? [])[0] as WrittenGovernance | undefined) ?? null,
	);
	return c.body(markdown, 200, { "Content-Type": MARKDOWN_CONTENT_TYPE, "Cache-Tag": DOCUMENTS_CACHE_TAG });
};
