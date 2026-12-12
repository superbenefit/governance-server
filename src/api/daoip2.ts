// The DAOIP-2 standard's documents as Zod schemas (docs/PLAN.md §6,
// Compliance rules), written from metagov/daostar DAOIPs/daoip-2.md
// (2025-07-15). They describe only the standard's fields: every object is
// loose, so our extension fields pass through. The route schemas in the other
// src/api modules are separate and describe our full responses.

import { getAddress } from "viem";
import { z } from "zod";

/** The `@context` of the daoURI document, the spec's literal string. */
export const DAO_CONTEXT = "http://www.daostar.org/schemas" as const;

/** The `@context` of every other document. */
export const CONTEXT = "https://www.daostar.org/schemas" as const;

/** Ethereum mainnet, the chain of every on-chain id. */
export const CHAIN_ID = 1;

/**
 * Fields the DAOIPs define on the daoURI document that we never publish:
 * embedded standard documents (the URI-less names) and other DAOIPs' URIs.
 */
export const RESERVED_DAO_FIELDS = [
	"members",
	"proposals",
	"activityLog",
	"governance",
	"contracts",
	"attestationIssuersURI",
	"grantPoolsURI",
	"legalURI",
	"taxURI",
] as const;

/** CAIP-10 account id on mainnet: `eip155:1:` and a 0x address (any case). */
export const CAIP10_PATTERN = /^eip155:1:0x[0-9a-fA-F]{40}$/;

/** The CAIP-10 id of `address` with the EIP-55 checksum: `eip155:1:0x…`. */
export function caip10(address: string): string {
	return `eip155:${CHAIN_ID}:${getAddress(address)}`;
}

/** §6 Ids: an Aragon proposal's id, `eip155:1:<plugin address>?proposalId=<on-chain id, decimal>`. */
export function aragonProposalId(plugin: string, proposalId: string): string {
	return `${caip10(plugin)}?proposalId=${BigInt(proposalId).toString()}`;
}

/** True when `id` is a CAIP-10 mainnet id whose address carries its EIP-55 checksum. */
export function isChecksummedCaip10(id: string): boolean {
	if (!CAIP10_PATTERN.test(id)) return false;
	const address = id.slice(`eip155:${CHAIN_ID}:`.length);
	return getAddress(address) === address;
}

/** The Snapshot space of the legacy proposals and votes. */
export const SNAPSHOT_SPACE_URL = "https://snapshot.org/#/superbenefit.eth" as const;

/**
 * A Snapshot proposal or vote id: lowercase 0x hex of 32 bytes (what the
 * Snapshot hub issues), or an IPFS CID (v0 base58 or v1 base32) as older
 * messages used.
 */
const SNAPSHOT_ID = "(?:0x[0-9a-f]{64}|Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58})";
const DECIMAL = "(?:0|[1-9][0-9]*)";

/** §6 Ids: `eip155:1:<plugin address>?proposalId=<decimal>`; the address's checksum is checked separately. */
export const ARAGON_PROPOSAL_ID_PATTERN = new RegExp(`^(eip155:1:0x[0-9a-fA-F]{40})\\?proposalId=${DECIMAL}$`);

/** §6 Ids: `https://snapshot.org/#/superbenefit.eth?proposalId=<snapshot id>`. */
export const SNAPSHOT_PROPOSAL_ID_PATTERN = new RegExp(`^https://snapshot\\.org/#/superbenefit\\.eth\\?proposalId=${SNAPSHOT_ID}$`);

/** §6 Ids: an on-chain activity, `eip155:1:<lowercase tx hash>:<log index>`. */
export const ACTIVITY_ID_PATTERN = new RegExp(`^eip155:1:0x[0-9a-f]{64}:${DECIMAL}$`);

/** §6 Ids: an off-chain activity, `https://snapshot.org/#/superbenefit.eth?voteId=<snapshot id>`. */
export const SNAPSHOT_VOTE_ID_PATTERN = new RegExp(`^https://snapshot\\.org/#/superbenefit\\.eth\\?voteId=${SNAPSHOT_ID}$`);

/** §6 Ids: a legacy proposal's id from its Snapshot id. */
export function snapshotProposalId(id: string): string {
	return `${SNAPSHOT_SPACE_URL}?proposalId=${id}`;
}

/** §6 Ids: a legacy vote's activity id from its Snapshot id. */
export function snapshotVoteId(id: string): string {
	return `${SNAPSHOT_SPACE_URL}?voteId=${id}`;
}

/** True when `id` is an Aragon proposal id with a checksummed plugin address, or a Snapshot proposal id. */
export function isProposalId(id: string): boolean {
	const aragon = ARAGON_PROPOSAL_ID_PATTERN.exec(id);
	if (aragon) return isChecksummedCaip10(aragon[1] ?? "");
	return SNAPSHOT_PROPOSAL_ID_PATTERN.test(id);
}

/** True when `id` is an on-chain activity id or a Snapshot vote id. */
export function isActivityId(id: string): boolean {
	return ACTIVITY_ID_PATTERN.test(id) || SNAPSHOT_VOTE_ID_PATTERN.test(id);
}

/** True when `address` is a plain 0x address with its EIP-55 checksum (call `from` and `to`). */
export function isChecksummedAddress(address: string): boolean {
	return /^0x[0-9a-fA-F]{40}$/.test(address) && getAddress(address) === address;
}

/**
 * JSON paths of every `null` or `""` inside `value`. The spec says a field with
 * no value "SHOULD be removed rather than left with an empty or null value".
 */
export function emptyFields(value: unknown, path = "$"): string[] {
	if (value === null || value === "") return [path];
	if (Array.isArray(value)) return value.flatMap((item, i) => emptyFields(item, `${path}[${i}]`));
	if (typeof value === "object") return Object.entries(value).flatMap(([key, item]) => emptyFields(item, `${path}.${key}`));
	return [];
}

const text = z.string().min(1);
const uri = z.url();
/** A member or contract id: "CAIP-10 address, DID address, or other URI identifier". */
const identifier = text;

/** The DAO JSON-LD Schema (the daoURI document). */
export const daoDocument = z.looseObject({
	"@context": z.literal(DAO_CONTEXT),
	type: z.literal("DAO"),
	name: text.optional(),
	description: text.optional(),
	membersURI: uri.optional(),
	proposalsURI: uri.optional(),
	activityLogURI: uri.optional(),
	governanceURI: uri.optional(),
	contractsURI: uri.optional(),
});

/** The Members JSON-LD Schema. */
export const membersDocument = z.looseObject({
	"@context": z.literal(CONTEXT),
	type: z.literal("DAO"),
	members: z.array(z.looseObject({ id: identifier })),
});

/** One call of a proposal, `CallDataEVM`. */
export const callDataEvm = z.looseObject({
	type: z.literal("CallDataEVM"),
	operation: text,
	from: text,
	to: text,
	value: text,
	data: z.string(),
});

/** The Proposals JSON-LD Schema. */
export const proposalsDocument = z.looseObject({
	"@context": z.literal(CONTEXT),
	proposals: z.array(
		z.looseObject({
			type: z.literal("proposal"),
			id: text,
			name: text.optional(),
			contentURI: uri.optional(),
			discussionURI: uri.optional(),
			status: text.optional(),
			calls: z.array(callDataEvm).optional(),
		}),
	),
});

/** The Activity Log JSON-LD Schema. */
export const activityLogDocument = z.looseObject({
	"@context": z.literal(CONTEXT),
	activities: z.array(
		z.looseObject({
			id: text,
			type: z.literal("activity"),
			proposal: z.looseObject({ type: z.literal("proposal"), id: text }),
			member: z.looseObject({ id: identifier }),
		}),
	),
});

/** The Contracts JSON-LD Schema. */
export const contractsDocument = z.looseObject({
	"@context": z.literal(CONTEXT),
	contracts: z.array(z.looseObject({ id: identifier, name: text.optional(), description: text.optional() })),
});

/** The URI fields DAOIP-2 defines on the daoURI document. Any other field ending in `URI` is an extension. */
export const STANDARD_DAO_URI_FIELDS = ["membersURI", "proposalsURI", "activityLogURI", "governanceURI", "contractsURI"] as const;

/**
 * The extension fields of a daoURI document that end in `URI`, each with the
 * key its document must hold (§6 Extensions: the name without the suffix).
 */
export function extensionUriFields(dao: Record<string, unknown>): { field: string; key: string }[] {
	return Object.keys(dao)
		.filter((field) => field.endsWith("URI") && !(STANDARD_DAO_URI_FIELDS as readonly string[]).includes(field))
		.map((field) => ({ field, key: field.slice(0, -"URI".length) }));
}

/** The five DAOIP-2 list documents the compliance test checks. */
export type ListDocument = "dao" | "members" | "proposals" | "activity" | "contracts";

const LIST_SCHEMAS = {
	dao: daoDocument,
	members: membersDocument,
	proposals: proposalsDocument,
	activity: activityLogDocument,
	contracts: contractsDocument,
} satisfies Record<ListDocument, z.ZodType>;

type Json = Record<string, unknown>;

function items(doc: Json, key: string): Json[] {
	const value = doc[key];
	return Array.isArray(value) ? value.filter((item): item is Json => typeof item === "object" && item !== null) : [];
}

function child(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? (value as Json)[key] : undefined;
}

/**
 * Every way `doc` breaks the §6 compliance rules, as readable lines; [] when
 * it complies. It checks the standard schema (which fixes `@context` and
 * `type`), the omitted empty fields, and every id against the §6 formats:
 * member, contract and body ids are checksummed CAIP-10, proposal ids are
 * Aragon or Snapshot ids, activity ids are on-chain or Snapshot vote ids, and
 * call `from` and `to` are checksummed plain addresses. The daoURI document
 * must not use a field the DAOIPs reserve, and its URIs must be absolute.
 */
export function complianceProblems(kind: ListDocument, value: unknown): string[] {
	const problems: string[] = [];
	const parsed = LIST_SCHEMAS[kind].safeParse(value);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) problems.push(`schema: $${issue.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("")}: ${issue.message}`);
	}
	for (const path of emptyFields(value)) problems.push(`empty: ${path}`);
	if (typeof value !== "object" || value === null) return problems;
	const doc = value as Json;
	const check = (ok: boolean, path: string, id: unknown, format: string) => {
		if (!ok) problems.push(`id: ${path} = ${JSON.stringify(id)} is not ${format}`);
	};
	const caip = (id: unknown, path: string) => check(typeof id === "string" && isChecksummedCaip10(id), path, id, "a checksummed CAIP-10 id");
	const proposal = (id: unknown, path: string) => check(typeof id === "string" && isProposalId(id), path, id, "an Aragon or Snapshot proposal id");
	const address = (id: unknown, path: string) => check(typeof id === "string" && isChecksummedAddress(id), path, id, "a checksummed 0x address");

	switch (kind) {
		case "dao":
			for (const field of RESERVED_DAO_FIELDS) if (field in doc) problems.push(`reserved: $.${field} is defined by a DAOIP`);
			for (const field of Object.keys(doc)) {
				const uriValue = doc[field];
				if (field.endsWith("URI") && !(typeof uriValue === "string" && URL.canParse(uriValue))) problems.push(`uri: $.${field} is not an absolute URI`);
			}
			break;
		case "members":
			items(doc, "members").forEach((member, i) => {
				caip(member.id, `$.members[${i}].id`);
				items(member, "memberships").forEach((m, j) => caip(m.body, `$.members[${i}].memberships[${j}].body`));
			});
			break;
		case "contracts":
			items(doc, "contracts").forEach((contract, i) => caip(contract.id, `$.contracts[${i}].id`));
			break;
		case "proposals":
			items(doc, "proposals").forEach((p, i) => {
				proposal(p.id, `$.proposals[${i}].id`);
				if (p.body !== undefined) caip(p.body, `$.proposals[${i}].body`);
				items(p, "calls").forEach((call, j) => {
					address(call.from, `$.proposals[${i}].calls[${j}].from`);
					address(call.to, `$.proposals[${i}].calls[${j}].to`);
				});
			});
			break;
		case "activity":
			items(doc, "activities").forEach((a, i) => {
				check(typeof a.id === "string" && isActivityId(a.id), `$.activities[${i}].id`, a.id, "an on-chain or Snapshot vote activity id");
				proposal(child(a.proposal, "id"), `$.activities[${i}].proposal.id`);
				caip(child(a.member, "id"), `$.activities[${i}].member.id`);
			});
			break;
	}
	return problems;
}
