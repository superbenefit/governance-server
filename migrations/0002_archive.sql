-- The schema of the 12-hour archive plan (docs/PLAN.md §5, §9 step 1).
-- Encodings are those of 0001_initial.sql.

-- No per-run state reads: the getter results table goes.
DROP TABLE proposal_reads;

-- sync_state: no cursor hash, no lease, no checks; the time of the last run.
ALTER TABLE sync_state DROP COLUMN cursor_hash;
ALTER TABLE sync_state DROP COLUMN synced_at;
ALTER TABLE sync_state DROP COLUMN lease_until;
ALTER TABLE sync_state DROP COLUMN checks_pending;
ALTER TABLE sync_state ADD COLUMN last_run_at INTEGER;

-- proposals: status is OPEN, or the outcome once archived. The rows written
-- under 0001 carry statuses from state reads that would read as archived, so
-- they are removed; the next run's rebuild writes the open rows again from
-- `events` (the code's rebuild_version is newer than the stored one).
DELETE FROM proposals;
ALTER TABLE proposals DROP COLUMN executable;
ALTER TABLE proposals DROP COLUMN read_block;
ALTER TABLE proposals ADD COLUMN proposer TEXT;
ALTER TABLE proposals ADD COLUMN created_log_index INTEGER;

-- activities: keyed to their proposal by (plugin, proposal_id) instead of the
-- slug, and written when the proposal is archived.
DROP TABLE activities;
CREATE TABLE activities (
	kind TEXT NOT NULL CHECK (kind IN ('created', 'vote', 'approval', 'executed')),
	plugin TEXT NOT NULL,
	proposal_id TEXT NOT NULL,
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

-- metadata: json is NULL when the content is undecodable.
CREATE TABLE metadata_0002 (
	cid TEXT NOT NULL PRIMARY KEY,
	json TEXT,
	fetched_at INTEGER NOT NULL
);
INSERT INTO metadata_0002 (cid, json, fetched_at) SELECT cid, json, fetched_at FROM metadata;
DROP TABLE metadata;
ALTER TABLE metadata_0002 RENAME TO metadata;
