// The cell file's front matter (docs/PLAN.md §4 Cells). This is the one
// definition of a cell file: the server reads files with it, the check
// (scripts/check-cell.mjs) uses the same code, and /api/v1/cells/schema.json
// publishes it as JSON Schema.

import { getAddress } from "viem";
import { z } from "zod";
import { CHAIN_ID } from "../api/daoip2";

/** A cell's slug: its file's name without `.md`. It can't look like an address, which is how a cell without a file is named. */
export const CELL_SLUG = /^(?!0x[0-9a-f]{40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CELL_SLUG_MAX = 64;

/** A GitHub repository as owner/name. */
export const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

const text = z.string().trim().min(1);
const httpsUrl = z.url({ protocol: /^https$/, error: "must be an https URL" });
const slug = z.string().max(CELL_SLUG_MAX).regex(CELL_SLUG, "must be a cell's slug: lowercase letters, numbers and hyphens");

/** A CAIP-10 id on Ethereum mainnet with a checksummed address. */
const account = z
	.string()
	.regex(new RegExp(`^eip155:${CHAIN_ID}:0x[0-9a-fA-F]{40}$`), `must be a CAIP-10 id on Ethereum, eip155:${CHAIN_ID}:0x…`)
	.refine((id) => isChecksummed(addressOf(id)), "the address does not have the EIP-55 checksum");

function isChecksummed(address: string): boolean {
	return getAddress(address.toLowerCase()) === address;
}

/** The address of a CAIP-10 id, as written. */
export function addressOf(id: string): string {
	return id.slice(id.lastIndexOf(":") + 1);
}

const fields = {
	title: text.meta({ description: "The cell's name." }),
	description: text.optional().meta({ description: "One or two sentences about the cell." }),
	account: account.meta({ description: "The account that signs for the cell, as a CAIP-10 id with a checksummed address." }),
	members: z
		.strictObject({
			source: z.literal("safe").meta({ description: "Where the member list is read from. safe: the owners of the Safe at `account`." }),
			cells: z.array(slug).min(1).optional().meta({ description: "Slugs of cells that are members but are not in the source's list." }),
		})
		.meta({ description: "The cell's members." }),
	repo: z
		.string()
		.regex(REPOSITORY, "must be a GitHub repository, owner/name")
		.optional()
		.meta({ description: "The cell's own governance repository on GitHub, owner/name. Only a file in the DAO's governance repository can name one." }),
	website: httpsUrl.optional().meta({ description: "The cell's website." }),
	avatar: httpsUrl.optional().meta({ description: "The cell's logo." }),
	issue: z.int().positive().optional().meta({ description: "The number of the issue the file was made from." }),
};

/** A cell file's front matter. Unknown keys are refused, so a misspelled key is an error. */
export const cellSchema = z
	.discriminatedUnion("hosting", [
		z.strictObject({ ...fields, hosting: z.literal("hosted").meta({ description: "The governance server hosts the cell's DAOIP-2 document." }) }),
		z.strictObject({
			...fields,
			hosting: z.literal("self").meta({ description: "The cell hosts its own DAOIP-2 document at `daoURI`." }),
			daoURI: httpsUrl.meta({ description: "The cell's own DAOIP-2 document." }),
		}),
	])
	.meta({ title: "Cell", description: "The front matter of a cell file, cells/<slug>.md." });

export type CellData = z.infer<typeof cellSchema>;
