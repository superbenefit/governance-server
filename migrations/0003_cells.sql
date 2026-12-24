-- Cells (docs/PLAN.md §4 Cells, §5): the cell files of the governance
-- repository, and what the chain says about each cell's account.

-- One row per cell file, as last accepted. A file that stops being valid
-- keeps its last good row.
CREATE TABLE cells (
	-- The file's name without .md: cells/<slug>.md.
	slug TEXT PRIMARY KEY,
	-- The repository the file is in (owner/name).
	repo TEXT NOT NULL,
	-- The cell's account, lowercase 0x hex. One cell per account.
	account TEXT NOT NULL UNIQUE,
	-- The whole front matter as a JSON object (src/cells/schema.ts).
	frontmatter TEXT NOT NULL,
	-- The Markdown after the front matter, unchanged.
	body TEXT NOT NULL
);

-- Each repository cell files are read from, with the files that were not
-- accepted in the last read.
CREATE TABLE cell_repositories (
	repo TEXT PRIMARY KEY,
	-- JSON array of { path, error }.
	file_errors TEXT NOT NULL DEFAULT '[]'
);

-- One row per cell account: every account named by a cell file, and every
-- signer of Operational Governance.
CREATE TABLE cell_accounts (
	account TEXT PRIMARY KEY,
	-- 1 when the account answered as a Safe, 0 when it did not, NULL before
	-- the first answer.
	is_safe INTEGER CHECK (is_safe IN (0, 1)),
	threshold INTEGER,
	-- The block the account was read at and when, Unix seconds.
	block INTEGER,
	read_at INTEGER,
	-- The daoURI text record of the account's ENS name.
	dao_uri TEXT,
	-- A self-hosted cell's own document, as { name, description }.
	document TEXT,
	-- The error of the last read. The other columns then hold the last good read.
	error TEXT
);

-- The members read from each cell's account: a Safe's owners.
CREATE TABLE cell_members (
	account TEXT NOT NULL,
	address TEXT NOT NULL,
	PRIMARY KEY (account, address)
);
