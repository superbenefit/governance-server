// Cell files, `cells/<slug>.md` (docs/PLAN.md §4 Cells). They come from the
// same archive as a repository's documents but are read one by one: a file
// that is not valid is reported and leaves the others, the documents and its
// own last good version alone.

import { DocumentError, type RepositoryFile, decodeText, parseFrontMatter } from "../documents/archive";
import { errorMessage } from "../sync/fetch";
import { CELL_SLUG, CELL_SLUG_MAX, type CellData, addressOf, cellSchema } from "./schema";

/** One valid cell file. */
export interface CellFile {
	slug: string;
	path: string;
	/** The cell's account, lowercase. */
	account: string;
	data: CellData;
	/** The Markdown after the front matter. */
	body: string;
}

export interface FileError {
	path: string;
	error: string;
}

const CELL_PATH = /^cells\/([^/]+)\.md$/;

/** Whether a repository path is a cell file. `readme.md` is a note for maintainers. */
export function isCellFile(path: string): boolean {
	return CELL_PATH.test(path) && !/\/readme\.md$/i.test(path);
}

/** Reads one cell file. Throws DocumentError, naming every problem, when it is not valid. */
export function parseCellFile(path: string, text: string): CellFile {
	const slug = CELL_PATH.exec(path)?.[1] ?? "";
	if (!CELL_SLUG.test(slug) || slug.length > CELL_SLUG_MAX) {
		throw new DocumentError(`${path}: the file's name must be lowercase letters, numbers and hyphens, at most ${CELL_SLUG_MAX}`);
	}
	const { frontmatter, body } = parseFrontMatter(path, text);
	const parsed = cellSchema.safeParse(frontmatter);
	if (!parsed.success) {
		const problems = parsed.error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
		throw new DocumentError(`${path}: ${problems.join("; ")}`);
	}
	return { slug, path, account: addressOf(parsed.data.account).toLowerCase(), data: parsed.data, body };
}

/** What a file is compared with: the cells already known from other files. */
export interface KnownCell {
	slug: string;
	account: string;
	/** The repository the cell's own file names, if any. */
	repo?: string;
}

/**
 * The problem a valid file has beside the other cells, or null: a slug,
 * account or repository is used once, and only a file in the DAO's own
 * governance repository can name a repository.
 */
export function conflictOf(file: CellFile, known: readonly KnownCell[], governanceRepo: string, inGovernanceRepo: boolean): string | null {
	const { repo } = file.data;
	if (repo !== undefined && !inGovernanceRepo) return `repo: only a cell file in ${governanceRepo} can name a repository`;
	if (repo !== undefined && sameRepo(repo, governanceRepo)) return "repo: this is the DAO's governance repository, not a cell's own";
	for (const cell of known) {
		if (cell.slug === file.slug) return `the slug ${file.slug} is already used by another cell`;
		if (cell.account === file.account) return `account: already used by the cell ${cell.slug}`;
		if (repo !== undefined && cell.repo !== undefined && sameRepo(repo, cell.repo)) return `repo: already used by the cell ${cell.slug}`;
	}
	return null;
}

/** GitHub repository names are case-insensitive. */
export function sameRepo(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

interface CellRow {
	slug: string;
	repo: string;
	account: string;
	frontmatter: string;
	body: string;
}

/**
 * Stores the cell files of one repository's archive and the errors of the
 * ones that were not accepted. Returns whether any cell changed. Cells whose
 * file is gone are removed; a file that is no longer valid keeps its row.
 */
export async function storeCellFiles(db: D1Database, repo: string, files: readonly RepositoryFile[], governanceRepo: string): Promise<{ cells: number; changed: boolean; errors: FileError[] }> {
	const { results: stored } = await db.prepare("SELECT slug, repo, account, frontmatter, body FROM cells").all<CellRow>();
	const mine = new Map(stored.filter((row) => sameRepo(row.repo, repo)).map((row) => [row.slug, row]));
	const knownOf = (row: CellRow): KnownCell => ({ slug: row.slug, account: row.account, repo: (JSON.parse(row.frontmatter) as CellData).repo });

	const errors: FileError[] = [];
	const parsed: CellFile[] = [];
	const known = stored.filter((row) => !sameRepo(row.repo, repo)).map(knownOf);
	const kept: string[] = [];
	const refuse = (path: string, error: string) => {
		errors.push({ path, error });
		const row = mine.get(path.slice("cells/".length, -".md".length));
		// Its last good version stays, unless another file now has that account.
		if (row === undefined || known.some((cell) => cell.account === row.account)) return;
		kept.push(row.slug);
		known.push(knownOf(row));
	};
	for (const { path, bytes } of files) {
		if (!isCellFile(path)) continue;
		try {
			parsed.push(parseCellFile(path, decodeText(path, bytes)));
		} catch (error) {
			refuse(path, errorMessage(error));
		}
	}
	const accepted: CellFile[] = [];
	for (const file of parsed) {
		const conflict = conflictOf(file, known, governanceRepo, sameRepo(repo, governanceRepo));
		if (conflict !== null) {
			refuse(file.path, `${file.path}: ${conflict}`);
			continue;
		}
		accepted.push(file);
		known.push({ slug: file.slug, account: file.account, repo: file.data.repo });
	}

	const rows = accepted.map((file): CellRow => ({ slug: file.slug, repo, account: file.account, frontmatter: JSON.stringify(file.data), body: file.body }));
	const changed =
		mine.size !== rows.length + kept.length ||
		rows.some((row) => {
			const old = mine.get(row.slug);
			return old === undefined || old.account !== row.account || old.frontmatter !== row.frontmatter || old.body !== row.body;
		});
	const recordErrors = db
		.prepare("INSERT INTO cell_repositories (repo, file_errors) VALUES (?1, ?2) ON CONFLICT(repo) DO UPDATE SET file_errors = excluded.file_errors")
		.bind(repo, JSON.stringify(errors));
	await db.batch(
		changed
			? [
					db.prepare("DELETE FROM cells WHERE repo = ?1 AND slug NOT IN (SELECT value FROM json_each(?2))").bind(repo, JSON.stringify(kept)),
					db
						.prepare(
							`INSERT INTO cells (slug, repo, account, frontmatter, body)
							SELECT json_extract(value, '$.slug'), json_extract(value, '$.repo'), json_extract(value, '$.account'),
								json_extract(value, '$.frontmatter'), json_extract(value, '$.body')
							FROM json_each(?1)`,
						)
						.bind(JSON.stringify(rows)),
					recordErrors,
				]
			: [recordErrors],
	);
	return { cells: rows.length + kept.length, changed, errors };
}
