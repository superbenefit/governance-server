// ingestDocuments() (docs/PLAN.md §4 Documents): loads the governance
// repository's published documents and cell files into D1, and marks the site
// for a rebuild when they change. Run by refresh() (src/cells/refresh.ts), with
// the pushed commit after a webhook delivery and with `main` on the cron.
//
// One archive download per run. The set is replaced in one D1 batch, so the
// API always serves one commit's documents. A run whose archive or documents
// are invalid keeps the last good set and records the error. Cell files are
// stored first and apart (src/cells/files.ts), so neither can hold up the
// other. Like sync(), it never throws and emits exactly one log line.

import { isCellFile, storeCellFiles } from "../cells/files";
import { errorMessage, type FetchFn, boundedFetch } from "../sync/fetch";
import { type Archive, type Document, isPublished, readArchive, readDocuments } from "./archive";

/** Cache-Tag on /api/v1/documents, purged when the set changes. */
export const DOCUMENTS_CACHE_TAG = "documents";

/** The archive download's limits. The repository's archive is under 100 KB today. */
export const ARCHIVE_TIMEOUT_MS = 15_000;
export const ARCHIVE_MAX_BYTES = 10_000_000;

export interface DocumentsSummary {
	event: "documents";
	outcome: "unchanged" | "updated" | "failed";
	ref: string;
	commit: string | null;
	documents: number | null;
	/** Cell files in use, and the ones that were not accepted. */
	cells: number | null;
	cell_errors: string[];
	duration_ms: number;
	error: string | null;
}

export interface IngestOptions {
	/** Branch name or full commit SHA; defaults to `main`. */
	ref?: string;
	/** Purges the API's cached responses by tag; the caller passes ctx.cache. */
	purge?: (tags: string[]) => Promise<unknown>;
	fetch?: FetchFn;
	now?: () => number;
	log?: (line: string) => void;
}


/** The documented source-archive URL for a branch or commit. */
export function archiveUrl(repo: string, ref: string): string {
	const path = /^[0-9a-f]{40}$/.test(ref) ? ref : `refs/heads/${ref}`;
	return `https://github.com/${repo}/archive/${path}.tar.gz`;
}

/** Downloads a repository's source archive and returns the files `wanted` accepts. */
export async function fetchArchive(repo: string, ref: string, wanted: (path: string) => boolean, doFetch: FetchFn): Promise<Archive> {
	const { body } = await boundedFetch(
		archiveUrl(repo, ref),
		{ headers: { "User-Agent": "superbenefit-governance-server" } },
		{ timeoutMs: ARCHIVE_TIMEOUT_MS, maxBytes: ARCHIVE_MAX_BYTES, fetch: doFetch },
	);
	return readArchive(body, ref, wanted);
}

/** SHA-256 of the documents' JSON, hex. */
export async function documentsHash(documents: readonly Document[]): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(documents)));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Replaces every row in one statement: json_each over the set as one bound JSON array. */
const INSERT_DOCUMENTS = `INSERT INTO documents (path, title, description, frontmatter, body)
SELECT json_extract(value, '$.path'), json_extract(value, '$.title'), json_extract(value, '$.description'),
	json(json_extract(value, '$.frontmatter')), json_extract(value, '$.body')
FROM json_each(?1)`;

export async function ingestDocuments(env: Pick<Env, "DB" | "GOVERNANCE_REPO">, options: IngestOptions = {}): Promise<DocumentsSummary> {
	const started = Date.now();
	const ref = options.ref ?? "main";
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const log = options.log ?? ((line: string) => console.log(line));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const repo = env.GOVERNANCE_REPO;
	const summary: DocumentsSummary = {
		event: "documents",
		outcome: "failed",
		ref,
		commit: null,
		documents: null,
		cells: null,
		cell_errors: [],
		duration_ms: 0,
		error: null,
	};

	try {
		const { commit, files } = await fetchArchive(repo, ref, (path) => isPublished(path) || isCellFile(path), doFetch);
		summary.commit = commit;

		const cells = await storeCellFiles(db, repo, files, repo);
		summary.cells = cells.cells;
		summary.cell_errors = cells.errors.map(({ error }) => error);
		// The site's Cells page is cached until its next build.
		if (cells.changed) await db.prepare("UPDATE sync_state SET site_build_pending = 1").run();

		const documents = readDocuments(files, isPublished);
		const hash = await documentsHash(documents);
		summary.documents = documents.length;
		const state = await db.prepare("SELECT documents_hash FROM sync_state LIMIT 1").first<{ documents_hash: string | null }>();
		const checkedAt = now();
		if (state?.documents_hash === hash) {
			await db
				.prepare("UPDATE sync_state SET documents_commit = ?1, documents_checked_at = ?2, documents_error = NULL")
				.bind(commit, checkedAt)
				.run();
			summary.outcome = "unchanged";
		} else {
			await db.batch([
				db.prepare("DELETE FROM documents"),
				db.prepare(INSERT_DOCUMENTS).bind(JSON.stringify(documents)),
				db
					.prepare("UPDATE sync_state SET documents_commit = ?1, documents_hash = ?2, documents_checked_at = ?3, documents_error = NULL, site_build_pending = 1")
					.bind(commit, hash, checkedAt),
			]);
			summary.outcome = "updated";
			// The site's build reads /api/v1/documents next, so drop the cached
			// copies first. A failed purge only leaves them for their max-age.
			await options.purge?.([DOCUMENTS_CACHE_TAG]).catch(() => {});
		}
	} catch (error) {
		summary.error = errorMessage(error);
		await db
			.prepare("UPDATE sync_state SET documents_checked_at = ?1, documents_error = ?2")
			.bind(now(), summary.error)
			.run()
			.catch(() => {});
	}
	summary.duration_ms = Date.now() - started;
	log(JSON.stringify(summary));
	return summary;
}
