// ingestCellRepositories() (docs/PLAN.md §4 Cells): loads the governance
// repository of each cell that has one. A repository is read only when a cell
// file in the DAO's own governance repository names it (`repo`), so no other
// repository can add one. It gives documents, served at
// /api/v1/cells/{slug}/documents, and cell files of its own, which can't
// change a cell from another repository.
//
// `main` is always loaded, never a commit a webhook names. Like
// ingestDocuments(), a load that fails keeps the last good set, never throws,
// and emits one log line per repository.

import { type Document, readDocuments } from "../documents/archive";
import { type IngestOptions, documentsHash, fetchArchive } from "../documents/ingest";
import { type FetchFn, errorMessage } from "../sync/fetch";
import { isCellFile, sameRepo, storeCellFiles } from "./files";

/** Cache-Tag on every answer under /api/v1/cells, purged when a cell, its members or its documents change. */
export const CELLS_CACHE_TAG = "cells";

/**
 * Whether a path in a cell's repository is a published document: index.md and
 * every Markdown file in a folder, except cell files, `readme.md` notes and
 * hidden folders.
 */
export function isCellDocument(path: string): boolean {
	if (path === "index.md") return true;
	return path.includes("/") && path.endsWith(".md") && !path.startsWith("cells/") && !/(^|\/)(\.|readme\.md$)/i.test(path);
}

export interface CellRepository {
	repo: string;
	cell: string;
}

/** The repositories the DAO's own cell files name, in slug order. */
export async function cellRepositories(db: D1Database, governanceRepo: string): Promise<CellRepository[]> {
	const { results } = await db
		.prepare("SELECT slug AS cell, json_extract(frontmatter, '$.repo') AS repo FROM cells WHERE lower(repo) = lower(?1) AND json_extract(frontmatter, '$.repo') IS NOT NULL ORDER BY slug")
		.bind(governanceRepo)
		.all<CellRepository>();
	return results;
}

const INSERT_CELL_DOCUMENTS = `INSERT INTO cell_documents (repo, path, title, description, frontmatter, body)
SELECT ?1, json_extract(value, '$.path'), json_extract(value, '$.title'), json_extract(value, '$.description'),
	json(json_extract(value, '$.frontmatter')), json_extract(value, '$.body')
FROM json_each(?2)`;

export interface CellRepositoriesSummary {
	/** `<repo>: <error>` for each repository that could not be loaded. */
	errors: string[];
	/** The error of each cell file that was not accepted. */
	cell_errors: string[];
}

/** Loads every cell's repository, or only `options.only`. */
export async function ingestCellRepositories(env: Pick<Env, "DB" | "GOVERNANCE_REPO">, options: IngestOptions & { only?: string } = {}): Promise<CellRepositoriesSummary> {
	const db = env.DB;
	const log = options.log ?? ((line: string) => console.log(line));
	const summary: CellRepositoriesSummary = { errors: [], cell_errors: [] };
	try {
		const repositories = await cellRepositories(db, env.GOVERNANCE_REPO);
		// A repository no cell names any more is dropped, with everything read from it.
		const current = JSON.stringify([env.GOVERNANCE_REPO, ...repositories.map(({ repo }) => repo)]);
		const dropped = ["cell_repositories", "cell_documents", "cells"].map((table) => db.prepare(`DELETE FROM ${table} WHERE repo NOT IN (SELECT value FROM json_each(?1))`).bind(current));
		await db.batch(dropped);
		for (const repository of repositories) {
			if (options.only !== undefined && !sameRepo(options.only, repository.repo)) continue;
			const { error, cell_errors } = await ingestRepository(env, repository, options, log);
			if (error !== null) summary.errors.push(`${repository.repo}: ${error}`);
			summary.cell_errors.push(...cell_errors);
		}
	} catch (error) {
		summary.errors.push(errorMessage(error));
		log(JSON.stringify({ event: "cell_documents", outcome: "failed", error: errorMessage(error) }));
	}
	return summary;
}

async function ingestRepository(env: Pick<Env, "DB" | "GOVERNANCE_REPO">, { repo, cell }: CellRepository, options: IngestOptions, log: (line: string) => void): Promise<{ error: string | null; cell_errors: string[] }> {
	const started = Date.now();
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const summary = { event: "cell_documents", outcome: "failed", repo, cell, commit: null as string | null, documents: null as number | null, cells: null as number | null, cell_errors: [] as string[], duration_ms: 0, error: null as string | null };
	try {
		await db.prepare("INSERT INTO cell_repositories (repo, cell) VALUES (?1, ?2) ON CONFLICT(repo) DO UPDATE SET cell = excluded.cell").bind(repo, cell).run();
		const { commit, files } = await fetchArchive(repo, "main", (path) => isCellDocument(path) || isCellFile(path), doFetch);
		summary.commit = commit;

		const cells = await storeCellFiles(db, repo, files, env.GOVERNANCE_REPO);
		summary.cells = cells.cells;
		summary.cell_errors = cells.errors.map(({ error }) => error);
		if (cells.changed) await db.prepare("UPDATE sync_state SET site_build_pending = 1").run();

		const documents: Document[] = readDocuments(files, isCellDocument);
		const hash = await documentsHash(documents);
		summary.documents = documents.length;
		const state = await db.prepare("SELECT documents_hash FROM cell_repositories WHERE repo = ?1").bind(repo).first<{ documents_hash: string | null }>();
		if (state?.documents_hash === hash) {
			await db.prepare("UPDATE cell_repositories SET commit_sha = ?2, checked_at = ?3, error = NULL WHERE repo = ?1").bind(repo, commit, now()).run();
			summary.outcome = "unchanged";
		} else {
			await db.batch([
				db.prepare("DELETE FROM cell_documents WHERE repo = ?1").bind(repo),
				db.prepare(INSERT_CELL_DOCUMENTS).bind(repo, JSON.stringify(documents)),
				db.prepare("UPDATE cell_repositories SET commit_sha = ?2, documents_hash = ?3, checked_at = ?4, error = NULL, site_build_pending = 1 WHERE repo = ?1").bind(repo, commit, hash, now()),
			]);
			summary.outcome = "updated";
			await options.purge?.([CELLS_CACHE_TAG]).catch(() => {});
		}
	} catch (error) {
		summary.error = errorMessage(error);
		await db
			.prepare("UPDATE cell_repositories SET checked_at = ?2, error = ?3 WHERE repo = ?1")
			.bind(repo, now(), summary.error)
			.run()
			.catch(() => {});
	}
	summary.duration_ms = Date.now() - started;
	log(JSON.stringify(summary));
	return summary;
}
