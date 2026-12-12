// ingestDocuments() (docs/PLAN.md §4 Documents): loads the governance
// repository's published documents into D1 and asks the site to rebuild when
// they change. Run by the GitHub webhook (src/documents/webhook.ts) with the
// pushed commit, and by the cron with `main` as the fallback.
//
// One archive download per run. The set is replaced in one D1 batch, so the
// API always serves one commit's documents. A run whose archive or documents
// are invalid keeps the last good set and records the error. Like sync(), it
// never throws and emits exactly one log line.

import { errorMessage, type FetchFn, boundedFetch } from "../sync/fetch";
import { type DocumentSet, readArchive } from "./archive";

/** Cache-Tag on /api/v1/documents, purged when the set changes. */
export const DOCUMENTS_CACHE_TAG = "documents";

/** The archive download's limits. The repository's archive is under 100 KB today. */
export const ARCHIVE_TIMEOUT_MS = 15_000;
export const ARCHIVE_MAX_BYTES = 10_000_000;
const HOOK_TIMEOUT_MS = 10_000;

export interface DocumentsSummary {
	event: "documents";
	outcome: "unchanged" | "updated" | "failed";
	ref: string;
	commit: string | null;
	documents: number | null;
	/** "requested" when the deploy hook accepted the request, "failed" when it did not, null when no request was due. */
	site_build: "requested" | "failed" | null;
	duration_ms: number;
	error: string | null;
}

export interface IngestOptions {
	/** Branch name or full commit SHA; defaults to `main`. */
	ref?: string;
	/** Purges the API's cached document responses; the caller passes ctx.cache. */
	purge?: (tags: string[]) => Promise<unknown>;
	fetch?: FetchFn;
	now?: () => number;
	log?: (line: string) => void;
}

type DocumentsEnv = Pick<Env, "DB" | "GOVERNANCE_REPO" | "SITE_DEPLOY_HOOK">;

/** The documented source-archive URL for a branch or commit. */
export function archiveUrl(repo: string, ref: string): string {
	const path = /^[0-9a-f]{40}$/.test(ref) ? ref : `refs/heads/${ref}`;
	return `https://github.com/${repo}/archive/${path}.tar.gz`;
}

/** SHA-256 of the set's JSON, hex. */
export async function documentsHash(set: DocumentSet): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(set.documents)));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Replaces every row in one statement: json_each over the set as one bound JSON array. */
const INSERT_DOCUMENTS = `INSERT INTO documents (path, title, description, frontmatter, body)
SELECT json_extract(value, '$.path'), json_extract(value, '$.title'), json_extract(value, '$.description'),
	json(json_extract(value, '$.frontmatter')), json_extract(value, '$.body')
FROM json_each(?1)`;

interface StateRow {
	documents_hash: string | null;
	site_build_pending: number;
}

export async function ingestDocuments(env: DocumentsEnv, options: IngestOptions = {}): Promise<DocumentsSummary> {
	const started = Date.now();
	const ref = options.ref ?? "main";
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const log = options.log ?? ((line: string) => console.log(line));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const summary: DocumentsSummary = {
		event: "documents",
		outcome: "failed",
		ref,
		commit: null,
		documents: null,
		site_build: null,
		duration_ms: 0,
		error: null,
	};
	const emit = () => {
		summary.duration_ms = Date.now() - started;
		log(JSON.stringify(summary));
		return summary;
	};

	let pending = false;
	try {
		const { body } = await boundedFetch(
			archiveUrl(env.GOVERNANCE_REPO, ref),
			{ headers: { "User-Agent": "superbenefit-governance-server" } },
			{ timeoutMs: ARCHIVE_TIMEOUT_MS, maxBytes: ARCHIVE_MAX_BYTES, fetch: doFetch },
		);
		const set = await readArchive(body, ref);
		const hash = await documentsHash(set);
		summary.commit = set.commit;
		summary.documents = set.documents.length;

		const state = await db.prepare("SELECT documents_hash, site_build_pending FROM sync_state LIMIT 1").first<StateRow>();
		const checkedAt = now();
		if (state?.documents_hash === hash) {
			await db
				.prepare("UPDATE sync_state SET documents_commit = ?1, documents_checked_at = ?2, documents_error = NULL")
				.bind(set.commit, checkedAt)
				.run();
			summary.outcome = "unchanged";
			pending = state.site_build_pending === 1;
		} else {
			await db.batch([
				db.prepare("DELETE FROM documents"),
				db.prepare(INSERT_DOCUMENTS).bind(JSON.stringify(set.documents)),
				db
					.prepare("UPDATE sync_state SET documents_commit = ?1, documents_hash = ?2, documents_checked_at = ?3, documents_error = NULL, site_build_pending = 1")
					.bind(set.commit, hash, checkedAt),
			]);
			summary.outcome = "updated";
			pending = true;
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
		return emit();
	}

	if (pending) {
		summary.site_build = await requestSiteBuild(env, doFetch);
		if (summary.site_build === "requested") {
			await db.prepare("UPDATE sync_state SET site_build_pending = 0").run();
		} else {
			summary.error = "the site's deploy hook did not accept the request; the next run asks again";
			await db.prepare("UPDATE sync_state SET documents_error = ?1").bind(summary.error).run();
		}
	}
	return emit();
}

/** POSTs the site's Workers Builds deploy hook. */
async function requestSiteBuild(env: DocumentsEnv, doFetch: FetchFn): Promise<"requested" | "failed"> {
	try {
		await boundedFetch(env.SITE_DEPLOY_HOOK, { method: "POST" }, { timeoutMs: HOOK_TIMEOUT_MS, maxBytes: 100_000, fetch: doFetch });
		return "requested";
	} catch {
		return "failed";
	}
}
