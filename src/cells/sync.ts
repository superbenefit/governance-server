// syncCells() (docs/PLAN.md §4 Cells): reads every cell's account from
// Ethereum. The accounts are the ones cell files name and the signers of
// Operational Governance, whether or not they have a file.
//
// For each account, at one finalized block: the owners and threshold when it
// is a Safe, the `daoURI` text record of its ENS name, and, for a cell that
// hosts its own DAOIP-2 document, that document's name and description. One
// account's failure keeps its last good read and leaves the others alone, and
// when no block can be read at all, every account records that error.
// Like sync(), it never throws and emits exactly one log line.

import { entityDocument } from "../api/daoip2";
import { CELL_BODY_SLUG } from "../sync/dao";
import { type EnsClient, ensClient, lookupText, resolveNames } from "../sync/ens";
import { type FetchFn, boundedFetchText, errorMessage } from "../sync/fetch";
import { type Pin, RpcClient } from "../sync/rpc";
import { readSafe } from "./safe";
import type { CellData } from "./schema";

/** The text record that holds an ENS name's daoURI (DAOIP-6). */
export const DAO_URI_RECORD = "daoURI";

const DOCUMENT_TIMEOUT_MS = 10_000;
const DOCUMENT_MAX_BYTES = 1_000_000;

export interface CellsSummary {
	event: "cells";
	outcome: "read" | "failed";
	block: number | null;
	accounts: number;
	/** Accounts that are Safes. */
	safes: number;
	/** `<account>: <error>` for each account that could not be read. */
	errors: string[];
	/** The name lookup that got no answer and stopped the lookups, if any. */
	names_failed: string | null;
	duration_ms: number;
	error: string | null;
}

export interface SyncCellsOptions {
	fetch?: FetchFn;
	now?: () => number;
	log?: (line: string) => void;
	/** Most ENS lookups each time names are looked up; defaults to ENS_MAX_PER_RUN. */
	nameLimit?: number;
}

/** Every cell account with its file's front matter, if it has one, and its ENS name. */
const ACCOUNTS_QUERY = `SELECT a.account, c.frontmatter, n.ens, s.document
FROM (
	SELECT account FROM cells
	UNION
	SELECT m.address FROM members m
	JOIN plugins p ON p.address = m.plugin AND p.slug = ?1 AND p.installed_block IS NOT NULL AND p.uninstalled_block IS NULL
) a
LEFT JOIN cells c ON c.account = a.account
LEFT JOIN names n ON n.address = a.account
LEFT JOIN cell_accounts s ON s.account = a.account
ORDER BY a.account`;

/** Records a read's error on each account of a JSON array, and keeps what the last good read stored. */
const RECORD_ERROR = `INSERT INTO cell_accounts (account, error) SELECT value, ?2 FROM json_each(?1) WHERE true
ON CONFLICT(account) DO UPDATE SET error = excluded.error`;

interface AccountRow {
	account: string;
	frontmatter: string | null;
	ens: string | null;
	/** The self-hosted document last read. */
	document: string | null;
}

/** The name and description of a self-hosted cell's DAOIP-2 document. */
export async function readDocument(uri: string, doFetch: FetchFn): Promise<string> {
	const text = await boundedFetchText(uri, { headers: { Accept: "application/json" } }, { timeoutMs: DOCUMENT_TIMEOUT_MS, maxBytes: DOCUMENT_MAX_BYTES, fetch: doFetch });
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`${uri}: not JSON`);
	}
	const parsed = entityDocument.safeParse(json);
	if (!parsed.success) throw new Error(`${uri}: not a DAOIP-2 document (${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")})`);
	return JSON.stringify({ name: parsed.data.name, description: parsed.data.description });
}

export async function syncCells(env: Pick<Env, "DB" | "RPC_URLS">, options: SyncCellsOptions = {}): Promise<CellsSummary> {
	const started = Date.now();
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const log = options.log ?? ((line: string) => console.log(line));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const summary: CellsSummary = { event: "cells", outcome: "failed", block: null, accounts: 0, safes: 0, errors: [], names_failed: null, duration_ms: 0, error: null };
	const recordError = (accounts: readonly string[], message: string) => db.prepare(RECORD_ERROR).bind(JSON.stringify(accounts), message).run();

	try {
		const rpc = RpcClient.fromEnv(env, { fetch: doFetch });
		const lookUpNames = async () => {
			const { failed } = await resolveNames(rpc, db, { now: now(), limit: options.nameLimit });
			summary.names_failed = failed && `${failed.address}: ${failed.error}`;
		};
		await lookUpNames();
		const { results: rows } = await db.prepare(ACCOUNTS_QUERY).bind(CELL_BODY_SLUG).all<AccountRow>();
		summary.accounts = rows.length;
		const gone = db.prepare("DELETE FROM cell_accounts WHERE account NOT IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(rows.map((row) => row.account)));
		const goneMembers = db.prepare("DELETE FROM cell_members WHERE account NOT IN (SELECT account FROM cell_accounts)");
		await db.batch([gone, goneMembers]);
		if (rows.length > 0) {
			const client = ensClient(rpc);
			let pin: Pin;
			try {
				pin = await rpc.pin();
			} catch (error) {
				await recordError(
					rows.map((row) => row.account),
					errorMessage(error),
				);
				throw error;
			}
			summary.block = pin.number;
			for (const row of rows) {
				try {
					if (await readAccount(db, client, row, pin.number, now(), doFetch)) summary.safes++;
				} catch (error) {
					const message = errorMessage(error);
					summary.errors.push(`${row.account}: ${message}`);
					await recordError([row.account], message);
				}
			}
			// The names of members read for the first time.
			await lookUpNames();
		}
		summary.outcome = "read";
	} catch (error) {
		summary.error = errorMessage(error);
	}
	summary.duration_ms = Date.now() - started;
	log(JSON.stringify(summary));
	return summary;
}

/** Reads one account and stores what it found. Returns whether it is a Safe. */
async function readAccount(db: D1Database, client: EnsClient, row: AccountRow, block: number, readAt: number, doFetch: FetchFn): Promise<boolean> {
	const data = row.frontmatter === null ? null : (JSON.parse(row.frontmatter) as CellData);
	const safe = await readSafe(client, row.account, block);
	const daoUri = row.ens === null ? null : await lookupText(client, row.ens, DAO_URI_RECORD);
	let error = data !== null && safe === null ? "the account is not a Safe" : null;
	let document: string | null = null;
	if (data?.hosting === "self") {
		try {
			document = await readDocument(data.daoURI, doFetch);
		} catch (caught) {
			error ??= errorMessage(caught);
			document = row.document;
		}
	}
	await db.batch([
		db
			.prepare(
				`INSERT INTO cell_accounts (account, is_safe, threshold, block, read_at, dao_uri, document, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
				ON CONFLICT(account) DO UPDATE SET is_safe = excluded.is_safe, threshold = excluded.threshold, block = excluded.block,
					read_at = excluded.read_at, dao_uri = excluded.dao_uri, document = excluded.document, error = excluded.error`,
			)
			.bind(row.account, safe === null ? 0 : 1, safe?.threshold ?? null, block, readAt, daoUri, document, error),
		db.prepare("DELETE FROM cell_members WHERE account = ?1").bind(row.account),
		db.prepare("INSERT INTO cell_members (account, address) SELECT ?1, value FROM json_each(?2)").bind(row.account, JSON.stringify(safe?.owners ?? [])),
	]);
	return safe !== null;
}
