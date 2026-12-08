-- Schema for governance-db: the eleven tables of docs/PLAN.md §5.
--
-- Encodings used by every table:
--   addresses, hashes, calldata  TEXT, lowercase 0x-prefixed hex
--   uint256 values and ids       TEXT, decimal (they overflow INTEGER)
--   block numbers, log indexes   INTEGER
--   times                        INTEGER, Unix seconds
--   flags                        INTEGER, 0 or 1
--   JSON columns                 TEXT holding JSON

-- Sync cursor, lease and health. Exactly one row, created here; sync() only
-- updates it. cursor_block is NULL until the first chunk is applied.
CREATE TABLE sync_state (
	cursor_block INTEGER,
	cursor_hash TEXT,
	synced_at INTEGER,
	last_error TEXT,
	lease_until INTEGER,
	rebuild_version INTEGER NOT NULL DEFAULT 0,
	checks_pending INTEGER NOT NULL DEFAULT 0 CHECK (checks_pending IN (0, 1))
);

INSERT INTO sync_state (cursor_block) VALUES (NULL);

-- DAO identity. At most one row, written by the rebuild.
CREATE TABLE dao (
	name TEXT,
	description TEXT,
	metadata_cid TEXT,
	dao_uri TEXT
);

-- Every decoded log, the source of all derived tables.
CREATE TABLE events (
	block INTEGER NOT NULL,
	time INTEGER NOT NULL,
	log_index INTEGER NOT NULL,
	tx TEXT NOT NULL,
	address TEXT NOT NULL,
	name TEXT NOT NULL,
	args TEXT NOT NULL,
	topics TEXT NOT NULL,
	data TEXT NOT NULL,
	PRIMARY KEY (block, log_index)
);

-- Derived: one row per plugin ever prepared for the DAO.
CREATE TABLE plugins (
	address TEXT NOT NULL PRIMARY KEY,
	kind TEXT NOT NULL,
	build TEXT,
	slug TEXT,
	name TEXT,
	settings TEXT,
	metadata_cid TEXT,
	supported INTEGER NOT NULL CHECK (supported IN (0, 1)),
	installed_block INTEGER,
	uninstalled_block INTEGER,
	helpers TEXT NOT NULL DEFAULT '[]'
);

-- Latest getter results per proposal. Not touched by the rebuild.
CREATE TABLE proposal_reads (
	plugin TEXT NOT NULL,
	proposal_id TEXT NOT NULL,
	status TEXT NOT NULL,
	executable INTEGER CHECK (executable IN (0, 1)),
	tally TEXT,
	read_block INTEGER NOT NULL,
	PRIMARY KEY (plugin, proposal_id)
);

-- Derived: one row per on-chain proposal.
CREATE TABLE proposals (
	plugin TEXT NOT NULL,
	proposal_id TEXT NOT NULL,
	slug TEXT NOT NULL UNIQUE,
	status TEXT,
	executable INTEGER CHECK (executable IN (0, 1)),
	proposal_type TEXT,
	proposal_type_source TEXT CHECK (proposal_type_source IN ('declared', 'derived')),
	title TEXT,
	summary TEXT,
	description TEXT,
	actions TEXT,
	tally TEXT,
	start_date INTEGER,
	end_date INTEGER,
	created_tx TEXT NOT NULL,
	executed_tx TEXT,
	metadata_cid TEXT,
	read_block INTEGER,
	PRIMARY KEY (plugin, proposal_id)
);

-- Derived: one row per proposal creation, vote, approval or execution log.
CREATE TABLE activities (
	kind TEXT NOT NULL CHECK (kind IN ('created', 'vote', 'approval', 'executed')),
	proposal_slug TEXT NOT NULL,
	member TEXT,
	option TEXT,
	weight TEXT,
	current INTEGER CHECK (current IN (0, 1)),
	block INTEGER NOT NULL,
	time INTEGER NOT NULL,
	tx TEXT NOT NULL,
	log_index INTEGER NOT NULL,
	PRIMARY KEY (block, log_index)
);

-- Derived: one row per member of each plugin.
CREATE TABLE members (
	plugin TEXT NOT NULL,
	address TEXT NOT NULL,
	role TEXT NOT NULL,
	weight TEXT,
	balance TEXT,
	delegate TEXT,
	since_tx TEXT NOT NULL,
	since_log_index INTEGER NOT NULL,
	PRIMARY KEY (plugin, address)
);

-- Derived: current grants. condition_addr is NULL when there is no condition.
CREATE TABLE permissions (
	where_addr TEXT NOT NULL,
	who_addr TEXT NOT NULL,
	permission_id TEXT NOT NULL,
	condition_addr TEXT,
	condition_state TEXT,
	granted_tx TEXT NOT NULL,
	granted_log_index INTEGER NOT NULL,
	PRIMARY KEY (where_addr, who_addr, permission_id)
);

-- Verified IPFS content, as fetched.
CREATE TABLE metadata (
	cid TEXT NOT NULL PRIMARY KEY,
	json TEXT NOT NULL,
	fetched_at INTEGER NOT NULL
);

-- ENS primary names. ens is NULL when the address has none.
CREATE TABLE names (
	address TEXT NOT NULL PRIMARY KEY,
	ens TEXT,
	resolved_at INTEGER NOT NULL
);
