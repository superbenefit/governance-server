// checkCells() (docs/PLAN.md §4 Cells): tells whether cell files are right
// before they are merged, with the code the server reads them with. Run by
// `npm run check-cell` (scripts/check-cell.mjs); the Worker doesn't use it.
//
// Four layers, in order: the front matter's shape and values (the schema), the
// other cells (each slug, account and repository is used once, and listed
// member cells exist), Ethereum (the account is a Safe with owners), and what
// the live server says about the cell now.

import { getAddress } from "viem";
import type { CellEntry } from "../api/cells";
import { ensClient } from "../sync/ens";
import { type FetchFn, boundedFetchText, errorMessage } from "../sync/fetch";
import { RpcClient } from "../sync/rpc";
import { type CellFile, type KnownCell, conflictOf, isCellFile, parseCellFile, sameRepo } from "./files";
import { readSafe } from "./safe";
import { readDocument } from "./sync";

export interface CheckInput {
	/** Path in the repository, cells/<slug>.md. */
	path: string;
	text: string;
	/** False for a file that is only there to be compared with. */
	check: boolean;
}

export interface FileReport {
	path: string;
	ok: boolean;
	errors: string[];
	/** The Safe's owners, checksummed, once read. */
	members?: string[];
	/** How many owners must sign. */
	threshold?: number;
	/** What the live server says about this cell; null when it doesn't have it. */
	server?: Pick<CellEntry, "state" | "name" | "readAt" | "error"> | null;
}

export interface CheckReport {
	ok: boolean;
	files: FileReport[];
	/** What could not be checked. */
	warnings: string[];
}

export interface CheckOptions {
	/** The repository the files are in (owner/name). */
	repo: string;
	fetch?: FetchFn;
}

type CheckEnv = Pick<Env, "RPC_URLS" | "GOVERNANCE_REPO" | "PUBLIC_URL">;

/** Checks the files marked for it. `files` is every file of the repository's cells/ folder. */
export async function checkCells(files: readonly CheckInput[], env: CheckEnv, options: CheckOptions): Promise<CheckReport> {
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const warnings: string[] = [];

	let live: CellEntry[] | null = null;
	try {
		const text = await boundedFetchText(`${env.PUBLIC_URL}/api/v1/cells`, {}, { timeoutMs: 15_000, maxBytes: 5_000_000, fetch: doFetch });
		live = (JSON.parse(text) as { cells: CellEntry[] }).cells;
	} catch (error) {
		warnings.push(`The live server's cells could not be read, so the files were compared only with each other: ${errorMessage(error)}`);
	}
	// Cells from this repository are compared as they are in the folder, not as
	// they are live. A detected cell has no file, so it takes no slug or account.
	const elsewhere = (live ?? []).filter(({ file }) => file !== undefined && !sameRepo(file.split("/").slice(3, 5).join("/"), options.repo));

	const reports = new Map<string, FileReport>();
	const parsed: CellFile[] = [];
	for (const { path, text, check } of files) {
		if (!isCellFile(path)) continue;
		const report: FileReport = { path, ok: false, errors: [] };
		if (check) reports.set(path, report);
		try {
			parsed.push(parseCellFile(path, text));
		} catch (error) {
			report.errors.push(errorMessage(error));
		}
	}

	const knownOf = (file: CellFile): KnownCell => ({ slug: file.slug, account: file.account, repo: file.data.repo });
	const others = elsewhere.map((cell): KnownCell => ({ slug: cell.slug, account: cell.address.toLowerCase(), repo: cell.repository?.split("/").slice(3, 5).join("/") }));
	const slugs = new Set([...others, ...parsed].map(({ slug }) => slug).concat((live ?? []).filter(({ file }) => file === undefined).map(({ slug }) => slug)));
	const rpc = RpcClient.fromEnv(env, { fetch: doFetch });
	const client = ensClient(rpc);
	let block: number | null = null;

	for (const file of parsed) {
		const report = reports.get(file.path);
		if (report === undefined) continue;
		const known = [...others, ...parsed.filter((other) => other !== file).map(knownOf)];
		const conflict = conflictOf(file, known, env.GOVERNANCE_REPO, sameRepo(options.repo, env.GOVERNANCE_REPO));
		if (conflict !== null) report.errors.push(conflict);
		for (const slug of file.data.members.cells ?? []) {
			if (slug === file.slug) report.errors.push(`members.cells: a cell can't list itself (${slug})`);
			else if (!slugs.has(slug)) report.errors.push(`members.cells: no cell has the slug ${slug}`);
		}
		try {
			block ??= (await rpc.pin()).number;
			const safe = await readSafe(client, file.account, block);
			if (safe === null) report.errors.push("account: this is not a Safe on Ethereum, so its members can't be read");
			else {
				report.members = safe.owners.map((owner) => getAddress(owner));
				report.threshold = safe.threshold;
			}
		} catch (error) {
			report.errors.push(`account: could not be read from Ethereum: ${errorMessage(error)}`);
		}
		if (file.data.hosting === "self") {
			try {
				await readDocument(file.data.daoURI, doFetch);
			} catch (error) {
				report.errors.push(`daoURI: ${errorMessage(error)}`);
			}
		}
		if (live !== null) {
			const cell = live.find(({ slug }) => slug === file.slug);
			report.server = cell === undefined ? null : { state: cell.state, name: cell.name, readAt: cell.readAt, error: cell.error };
		}
	}
	for (const report of reports.values()) report.ok = report.errors.length === 0;
	const list = [...reports.values()];
	return { ok: list.length > 0 && list.every(({ ok }) => ok), files: list, warnings };
}

/** What an account is, before it has a file. */
export async function checkAccount(address: string, env: Pick<Env, "RPC_URLS">, options: { fetch?: FetchFn } = {}): Promise<{ account: string; safe: boolean; members: string[]; threshold?: number }> {
	const rpc = RpcClient.fromEnv(env, options);
	const safe = await readSafe(ensClient(rpc), address.toLowerCase(), (await rpc.pin()).number);
	return { account: `eip155:1:${getAddress(address)}`, safe: safe !== null, members: safe?.owners.map((owner) => getAddress(owner)) ?? [], threshold: safe?.threshold };
}
