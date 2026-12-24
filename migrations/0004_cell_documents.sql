-- A cell's own governance repository (docs/PLAN.md §4 Cells, §5): the state of
-- the last load, and the documents published from it.

-- The cell that names the repository; NULL for the DAO's governance
-- repository, whose documents are in `documents` and `sync_state`.
ALTER TABLE cell_repositories ADD COLUMN cell TEXT;
ALTER TABLE cell_repositories ADD COLUMN commit_sha TEXT;
ALTER TABLE cell_repositories ADD COLUMN documents_hash TEXT;
ALTER TABLE cell_repositories ADD COLUMN checked_at INTEGER;
ALTER TABLE cell_repositories ADD COLUMN error TEXT;
-- Whether the cell's site still has to be told to rebuild.
ALTER TABLE cell_repositories ADD COLUMN site_build_pending INTEGER NOT NULL DEFAULT 0;

CREATE TABLE cell_documents (
	repo TEXT NOT NULL,
	-- Path in the repository, e.g. policies/metagovernance/voting-policy.md.
	path TEXT NOT NULL,
	title TEXT NOT NULL,
	description TEXT,
	-- The whole front matter as a JSON object.
	frontmatter TEXT NOT NULL,
	-- The Markdown after the front matter, unchanged.
	body TEXT NOT NULL,
	PRIMARY KEY (repo, path)
);
