import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The §5 tables of docs/PLAN.md and their columns, in the order the
// migration creates them.
const SCHEMA: Record<string, string[]> = {
	sync_state: ["cursor_block", "last_error", "rebuild_version", "last_run_at", "documents_commit", "documents_hash", "documents_checked_at", "documents_error", "site_build_pending"],
	dao: ["name", "description", "metadata_cid", "dao_uri"],
	events: ["block", "time", "log_index", "tx", "address", "name", "args", "topics", "data"],
	plugins: [
		"address",
		"kind",
		"build",
		"slug",
		"name",
		"settings",
		"metadata_cid",
		"supported",
		"installed_block",
		"uninstalled_block",
		"helpers",
	],
	proposals: [
		"plugin",
		"proposal_id",
		"slug",
		"status",
		"proposal_type",
		"proposal_type_source",
		"title",
		"summary",
		"description",
		"actions",
		"tally",
		"start_date",
		"end_date",
		"created_tx",
		"executed_tx",
		"metadata_cid",
		"proposer",
		"created_log_index",
	],
	activities: [
		"kind",
		"plugin",
		"proposal_id",
		"member",
		"option",
		"weight",
		"current",
		"block",
		"time",
		"tx",
		"log_index",
	],
	members: [
		"plugin",
		"address",
		"role",
		"weight",
		"balance",
		"delegate",
		"since_tx",
		"since_log_index",
	],
	permissions: [
		"where_addr",
		"who_addr",
		"permission_id",
		"condition_addr",
		"condition_state",
		"granted_tx",
		"granted_log_index",
	],
	metadata: ["cid", "json", "fetched_at"],
	names: ["address", "ens", "resolved_at"],
	documents: ["path", "title", "description", "frontmatter", "body"],
};

async function columns(table: string): Promise<string[]> {
	const { results } = await env.DB.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid")
		.bind(table)
		.all<{ name: string }>();
	return results.map((row) => row.name);
}

describe("migration", () => {
	it("creates exactly the eleven §5 tables", async () => {
		const { results } = await env.DB.prepare(
			"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name",
		).all<{ name: string }>();
		expect(results.map((row) => row.name)).toEqual(Object.keys(SCHEMA).sort());
	});

	for (const [table, expected] of Object.entries(SCHEMA)) {
		it(`gives ${table} exactly the §5 columns`, async () => {
			expect(await columns(table)).toEqual(expected);
		});
	}

	it("keeps the on-chain daoURI out of sync_state", async () => {
		expect(await columns("sync_state")).not.toContain("onchain_dao_uri");
	});

	it("drops proposal_reads and the live-data columns", async () => {
		expect(Object.keys(SCHEMA)).not.toContain("proposal_reads");
		const dropped = ["cursor_hash", "synced_at", "lease_until", "checks_pending", "executable", "read_block", "proposal_slug"];
		for (const table of Object.keys(SCHEMA)) {
			for (const column of await columns(table)) expect(dropped, `${table}.${column}`).not.toContain(column);
		}
	});

	it("accepts a metadata row with a null json (undecodable content)", async () => {
		await env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, NULL, ?)").bind("QmUndecodable", 1).run();
		try {
			expect(await env.DB.prepare("SELECT json FROM metadata WHERE cid = ?").bind("QmUndecodable").first()).toEqual({ json: null });
		} finally {
			await env.DB.prepare("DELETE FROM metadata WHERE cid = ?").bind("QmUndecodable").run();
		}
	});

	it("seeds the single sync_state row", async () => {
		const { results } = await env.DB.prepare("SELECT * FROM sync_state").all();
		expect(results).toEqual([
			{
				cursor_block: null,
				last_error: null,
				rebuild_version: 0,
				last_run_at: null,
				documents_commit: null,
				documents_hash: null,
				documents_checked_at: null,
				documents_error: null,
				site_build_pending: 0,
			},
		]);
	});
});

describe("events", () => {
	const insert = (tx: string) =>
		env.DB.prepare(
			"INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
			.bind(
				26329757,
				1730000000,
				3,
				tx,
				"0x652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd",
				"MetadataSet",
				"{}",
				"[]",
				"0x",
			)
			.run();

	it("rejects a second row with the same (block, log_index)", async () => {
		await insert(`0x${"a".repeat(64)}`);
		await expect(insert(`0x${"b".repeat(64)}`)).rejects.toThrow(
			/UNIQUE constraint failed: events\.block, events\.log_index/,
		);
		const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>();
		expect(row?.n).toBe(1);
	});
});
