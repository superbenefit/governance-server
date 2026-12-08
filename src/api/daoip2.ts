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
