import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The §5 tables of docs/PLAN.md and their columns, in order.
const SCHEMA: Record<string, string[]> = {
	sync_state: [
		"cursor_block",
		"cursor_hash",
		"synced_at",
		"last_error",
		"lease_until",
		"rebuild_version",
		"checks_pending",
	],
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
	proposal_reads: ["plugin", "proposal_id", "status", "executable", "tally", "read_block"],
	proposals: [
		"plugin",
		"proposal_id",
		"slug",
		"status",
		"executable",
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
		"read_block",
	],
	activities: [
		"kind",
		"proposal_slug",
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

	it("seeds the single sync_state row", async () => {
		const { results } = await env.DB.prepare("SELECT * FROM sync_state").all();
		expect(results).toEqual([
			{
				cursor_block: null,
				cursor_hash: null,
				synced_at: null,
				last_error: null,
				lease_until: null,
				rebuild_version: 0,
				checks_pending: 0,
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
