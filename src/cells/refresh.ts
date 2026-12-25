// refresh() (docs/PLAN.md §4): what a push to a governance repository and each
// cron tick do after the chain sync, in order: load the DAO's documents and
// cell files, load the repositories those cells name, read the cells' accounts
// from Ethereum, then ask each site to rebuild if what it shows changed. No
// step throws, and each records its own failures.
//
// load() is all of it but the last step, for the first load
// (src/first-load.ts), which asks the sites only once everything is loaded.

import { requestSiteBuilds } from "../documents/builds";
import { type DocumentsSummary, type IngestOptions, ingestDocuments } from "../documents/ingest";
import { CELLS_CACHE_TAG, type CellRepositoriesSummary, ingestCellRepositories } from "./repositories";
import { type CellsSummary, syncCells } from "./sync";

export interface RefreshOptions extends IngestOptions {
	/** The cell repository a webhook delivery came from: the DAO's own repository and the other cells' are then left alone. */
	cellRepo?: string;
	/** Most ENS lookups each time names are looked up; defaults to ENS_MAX_PER_RUN. */
	nameLimit?: number;
}

/**
 * What `/api/v1/cells` says about every cell, apart from when it was read:
 * the cell files, each account's threshold, name and self-hosted document, and
 * the members with their names.
 */
const CELLS_STATE = `SELECT json_array(
	(SELECT json_group_array(json_array(slug, account, frontmatter, body)) FROM (SELECT * FROM cells ORDER BY slug)),
	(SELECT json_group_array(json_array(account, threshold, document, ens)) FROM (
		SELECT a.account, a.threshold, a.document, n.ens FROM cell_accounts a LEFT JOIN names n ON n.address = a.account ORDER BY a.account)),
	(SELECT json_group_array(json_array(account, address, ens)) FROM (
		SELECT m.account, m.address, n.ens FROM cell_members m LEFT JOIN names n ON n.address = m.address ORDER BY m.account, m.address))
) AS state`;

/** The state, or null when it can't be read; the next run compares again. */
async function cellsState(db: D1Database): Promise<string | null> {
	return db
		.prepare(CELLS_STATE)
		.first<string>("state")
		.catch(() => null);
}

/**
 * Marks a build of the governance site and of every cell's own site as due.
 * They all show the cells: the governance site's Cells page is cached until its
 * next build, and the cells' sites are built ahead of time.
 */
async function markSites(db: D1Database): Promise<void> {
	await db
		.batch([db.prepare("UPDATE sync_state SET site_build_pending = 1"), db.prepare("UPDATE cell_repositories SET site_build_pending = 1 WHERE cell IS NOT NULL")])
		.catch(() => {});
}

/** What each step of a load reported. `documents` is null when only one cell's repository was loaded. */
export interface LoadSummary {
	documents: DocumentsSummary | null;
	repositories: CellRepositoriesSummary;
	cells: CellsSummary;
}

export async function refresh(env: Env, options: RefreshOptions = {}): Promise<void> {
	await load(env, options);
	await requestSiteBuilds(env, options);
}

/** Loads the documents and the cells, and marks the builds that are due. */
export async function load(env: Env, options: RefreshOptions = {}): Promise<LoadSummary> {
	const { cellRepo, ...rest } = options;
	const before = await cellsState(env.DB);
	const documents = cellRepo === undefined ? await ingestDocuments(env, rest) : null;
	const repositories = await ingestCellRepositories(env, { ...rest, only: cellRepo });
	const cells = await syncCells(env, rest);
	const after = await cellsState(env.DB);
	if (before !== null && after !== null && after !== before) {
		await markSites(env.DB);
		// The builds read /api/v1/cells next, so drop the cached copies first.
		await options.purge?.([CELLS_CACHE_TAG]).catch(() => {});
	}
	return { documents, repositories, cells };
}
