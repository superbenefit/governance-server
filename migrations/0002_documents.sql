-- Governance documents (docs/PLAN.md §5, R6): the published Markdown files of
-- the governance repository, replaced as one set by ingestDocuments().
CREATE TABLE documents (
	-- Path in the repository, e.g. policies/metagovernance/voting-policy.md.
	path TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	description TEXT,
	-- The whole front matter as a JSON object.
	frontmatter TEXT NOT NULL,
	-- The Markdown after the front matter, unchanged.
	body TEXT NOT NULL
);

-- The commit the documents came from, the set's SHA-256, the last check and
-- its error, and whether the site still has to be told to rebuild.
ALTER TABLE sync_state ADD COLUMN documents_commit TEXT;
ALTER TABLE sync_state ADD COLUMN documents_hash TEXT;
ALTER TABLE sync_state ADD COLUMN documents_checked_at INTEGER;
ALTER TABLE sync_state ADD COLUMN documents_error TEXT;
ALTER TABLE sync_state ADD COLUMN site_build_pending INTEGER NOT NULL DEFAULT 0;
