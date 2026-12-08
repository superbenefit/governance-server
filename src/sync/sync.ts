// sync(): the cron-driven run (docs/PLAN.md §4 Sync steps 1–8, §2 "Why a
// plain cron", §8 Failure behaviour).
//
//  1. Lease: take `sync_state.lease_until` for 10 minutes with one
//     conditional UPDATE; a run that finds it in the future exits with no RPC
//     call and no write.
//  2. Pin `F`. When `F` is not past the cursor, release the lease and exit.
//  3. Logs from `cursor + 1` to `F` in verified chunks (logs.ts), with the
//     watch list recomputed from the stored events (discovery.ts). Each chunk
//     with events is written with the new cursor in one D1 batch(), so events
//     and cursor never disagree. A chunk with no events writes nothing: its
//     cursor is carried to the next write (the next chunk with events, or the
//     record in step 8), so an idle run writes only the `sync_state` row.
//  4. Metadata for every stored CID not yet in `metadata` (ipfs.ts).
//  5. Rebuild when the stored `rebuild_version` is older than the code's or
//     this run stored new metadata. A chunk batch that stores events sets
//     `rebuild_version = 0` in the same batch, so "this run stored events" is
//     durable: a run that dies between a chunk and its rebuild leaves the
//     version at 0 and the next run rebuilds. The rebuild writes the code's
//     version in its own single batch.
//  6. State reads and checks at `F` (checks.ts readAtPin), only once the
//     cursor has reached `F`.
//  7. ENS names (ens.ts).
//  8. Record the cursor, `synced_at` and `last_error`, and release the lease,
//     in one UPDATE.
//
// Any error stops the run at that step; step 8 still runs and records it.
// Each run emits exactly one structured log line (JSON on console.log).
//
// Choices the plan leaves open:
// - `cursor_hash` is the hash of the cursor block when the cursor is the
//   pinned `F` (pin.hash), and NULL while a backfill has stopped short of `F`
//   (the hash of a chunk's last block is not fetched). It is informational.
// - `synced_at` is the wall-clock time of the last run that ended without an
//   error and got past the pin; a run that exits because `F` has not moved,
//   or that fails, leaves it, so the data ages (§8 "Finality stalls").
// - `last_error` is the failing step and its message. A run without an error
//   clears it, except a check failure (checks.ts) while checks are still
//   pending and were not run this run: that stays until the checks run again.
// - A run starts at most MAX_CHUNKS_PER_RUN chunks and starts none after
//   LOG_BUDGET_SECONDS, so a long backfill spreads over several runs and each
//   run ends well inside its lease.

import type { Hex } from "viem";
import { REBUILD_VERSION, derive, loadEvents, loadMetadata, loadReads, rebuildStatements } from "./apply";
import { CHECK_FAILURE_PREFIX, type PinReads, readAtPin } from "./checks";
import { DAO_CREATION_BLOCK } from "./dao";
import { DISCOVERY_EVENTS, type Discovery, type TimedEvent, discover, discoverChunk, watchAddresses } from "./discovery";
import { resolveNames } from "./ens";
import { type FetchFn, errorMessage } from "./fetch";
import { METADATA_EVENTS, fetchMetadata, metadataCids, parseGateways } from "./ipfs";
import { INITIAL_CHUNK_BLOCKS, fetchChunk } from "./logs";
import { type Pin, RpcClient } from "./rpc";

/** How long a run holds the lease (§4 step 1). */
export const LEASE_SECONDS = 10 * 60;
/** No chunk is started this long after the run began. */
export const LOG_BUDGET_SECONDS = 5 * 60;
/** Most log chunks one run fetches. */
export const MAX_CHUNKS_PER_RUN = 100;
/** Longest `last_error` stored. */
export const MAX_ERROR_LENGTH = 2_000;

export interface SyncOptions {
	/** Every outbound request (RPC, IPFS, ENS); defaults to the global fetch. Injected in tests. */
	fetch?: FetchFn;
	/** Unix seconds; defaults to the clock. */
	now?: () => number;
	/** The code's rebuild version; defaults to REBUILD_VERSION. */
	rebuildVersion?: number;
	maxChunks?: number;
	/** Receives the run's one log line; defaults to console.log. */
	log?: (line: string) => void;
}

export type SyncOutcome =
	/** Another run holds the lease. */
	| "leased"
	/** `F` has not advanced past the cursor. */
	| "unchanged"
	/** The cursor reached `F`. */
	| "synced"
	/** The run stopped short of `F` by its chunk or time budget (backfilling). */
	| "partial"
	/** A step failed; `error` says which. */
	| "failed";

/** The run's summary: the fields of its log line. */
export interface SyncSummary {
	event: "sync";
	outcome: SyncOutcome;
	/** The pinned block `F`, once pinned. */
	pin: number | null;
	cursor_before: number | null;
	cursor: number | null;
	/** Blocks from the cursor to `F`, once pinned. */
	behind: number | null;
	chunks: number;
	/** `events` rows inserted. */
	events: number;
	metadata_stored: number;
	metadata_pending: number;
	rebuilt: boolean;
	/** Proposal reads written at `F`; null when step 6 did not run. */
	reads: number | null;
	/** "passed" or "failed" when checks ran, else null. */
	checks: "passed" | "failed" | null;
	names_resolved: number;
	names_failed: string | null;
	/** Outbound requests made (RPC, IPFS and ENS). */
	requests: number;
	duration_ms: number;
	error: string | null;
}

interface LeaseRow {
	cursor_block: number | null;
	rebuild_version: number;
}

/** Takes the lease when it is free or expired; null when another run holds it. */
async function takeLease(db: D1Database, now: number): Promise<{ row: LeaseRow; lease: number } | null> {
	const lease = now + LEASE_SECONDS;
	const row = await db
		.prepare("UPDATE sync_state SET lease_until = ?1 WHERE lease_until IS NULL OR lease_until <= ?2 RETURNING cursor_block, rebuild_version")
		.bind(lease, now)
		.first<LeaseRow>();
	return row ? { row, lease } : null;
}

/** The stored events discovery reads, in order. */
async function discoveryEvents(db: D1Database): Promise<TimedEvent[]> {
	const names = DISCOVERY_EVENTS.map(() => "?").join(", ");
	const { results } = await db
		.prepare(`SELECT block, time, log_index, tx, address, name, args, topics, data FROM events WHERE name IN (${names}) ORDER BY block, log_index`)
		.bind(...DISCOVERY_EVENTS)
		.all<TimedEvent>();
	return results;
}

/** Every stored CID (MetadataSet and ProposalCreated), in event order. */
async function storedCids(db: D1Database): Promise<string[]> {
	const names = METADATA_EVENTS.map(() => "?").join(", ");
	const { results } = await db
		.prepare(`SELECT name, args FROM events WHERE name IN (${names}) ORDER BY block, log_index`)
		.bind(...METADATA_EVENTS)
		.all<{ name: string; args: string }>();
	return metadataCids(results);
}

const INSERT_EVENT =
	"INSERT OR IGNORE INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

class StepError extends Error {
	constructor(
		readonly step: string,
		readonly cause: unknown,
	) {
		super(`${step}: ${errorMessage(cause)}`);
	}
}

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		throw error instanceof StepError ? error : new StepError(name, error);
	}
}

/** Runs §4 steps 1–8 once. Never throws: failures are recorded in `last_error` and the log line. */
export async function sync(env: Pick<Env, "DB" | "RPC_URLS" | "IPFS_GATEWAYS">, options: SyncOptions = {}): Promise<SyncSummary> {
	const db = env.DB;
	const started = Date.now();
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const rebuildVersion = options.rebuildVersion ?? REBUILD_VERSION;
	const maxChunks = options.maxChunks ?? MAX_CHUNKS_PER_RUN;
	const log = options.log ?? ((line: string) => console.log(line));

	let requests = 0;
	const baseFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const countedFetch: FetchFn = (input, init) => {
		requests++;
		return baseFetch(input, init);
	};

	const summary: SyncSummary = {
		event: "sync",
		outcome: "failed",
		pin: null,
		cursor_before: null,
		cursor: null,
		behind: null,
		chunks: 0,
		events: 0,
		metadata_stored: 0,
		metadata_pending: 0,
		rebuilt: false,
		reads: null,
		checks: null,
		names_resolved: 0,
		names_failed: null,
		requests: 0,
		duration_ms: 0,
		error: null,
	};
	const emit = () => {
		summary.requests = requests;
		summary.duration_ms = Date.now() - started;
		log(JSON.stringify(summary));
		return summary;
	};

	// 1. Lease.
	const runStart = now();
	let taken: Awaited<ReturnType<typeof takeLease>>;
	try {
		taken = await takeLease(db, runStart);
	} catch (error) {
		summary.error = `lease: ${errorMessage(error)}`;
		return emit();
	}
	if (taken === null) {
		summary.outcome = "leased";
		return emit();
	}
	const { lease } = taken;
	let storedVersion = taken.row.rebuild_version;
	let cursor = taken.row.cursor_block;
	let cursorHash: Hex | null = null;
	summary.cursor_before = cursor;

	const client = RpcClient.fromEnv(env, { fetch: countedFetch });
	let pin: Pin | null = null;
	let unchanged = false;
	let checksRan = false;
	let error: StepError | null = null;

	try {
		// 2. Pin.
		pin = await step("pin", () => client.pin());
		const F = pin.number;
		summary.pin = F;
		if (cursor !== null && cursor >= F) {
			unchanged = true;
		} else {
			// 3. Logs.
			let from = cursor === null ? DAO_CREATION_BLOCK : cursor + 1;
			let size = INITIAL_CHUNK_BLOCKS;
			let discovery: Discovery | null = null;
			while (from <= F) {
				if (summary.chunks >= maxChunks || now() - runStart >= LOG_BUDGET_SECONDS) break;
				const chunkFrom = from;
				const { written, next } = await step("logs", async () => {
					discovery ??= discover(await discoveryEvents(db));
					const chunk = await fetchChunk(client, { fromBlock: chunkFrom, toBlock: F, head: F, watch: watchAddresses(discovery), size });
					const result = await discoverChunk(client, discovery, chunk, F);
					const hash = chunk.toBlock === F ? pin!.hash : null;
					let inserted = 0;
					if (result.events.length > 0) {
						const statements = [
							...result.events.map((e) => db.prepare(INSERT_EVENT).bind(e.block, e.time, e.log_index, e.tx, e.address, e.name, e.args, e.topics, e.data)),
							db
								.prepare("UPDATE sync_state SET cursor_block = ?1, cursor_hash = ?2, rebuild_version = 0 WHERE lease_until = ?3")
								.bind(chunk.toBlock, hash, lease),
						];
						const results = await db.batch(statements);
						const cursorWrite = results.at(-1);
						if (!cursorWrite || cursorWrite.meta.changes !== 1) throw new Error("the lease was lost; the cursor was not moved");
						for (const r of results.slice(0, -1)) inserted += r.meta.changes;
						storedVersion = 0;
					}
					discovery = result.discovery;
					size = chunk.size;
					return { written: { toBlock: chunk.toBlock, hash, inserted }, next: chunk.toBlock + 1 };
				});
				summary.chunks++;
				summary.events += written.inserted;
				cursor = written.toBlock;
				cursorHash = written.hash;
				from = next;
			}
			const atF = cursor !== null && cursor >= F;

			// 4. Metadata.
			const metadata = await step("metadata", async () =>
				fetchMetadata(db, await storedCids(db), { gateways: parseGateways(env.IPFS_GATEWAYS), fetch: countedFetch, now }),
			);
			summary.metadata_stored = metadata.stored.length;
			summary.metadata_pending = metadata.pending.length;

			// 5. Rebuild.
			if (storedVersion < rebuildVersion || metadata.newMetadata) {
				await step("rebuild", async () => {
					const [events, stored, reads] = await Promise.all([loadEvents(db), loadMetadata(db), loadReads(db)]);
					const derived = derive(events, stored, reads);
					await db.batch([...rebuildStatements(db, derived), db.prepare("UPDATE sync_state SET rebuild_version = ?").bind(rebuildVersion)]);
				});
				storedVersion = rebuildVersion;
				summary.rebuilt = true;
			}

			// 6. State reads and checks, once the cursor has reached F.
			if (atF) {
				const reads: PinReads = await step("read", () => readAtPin(client, db, pin!, cursor));
				summary.reads = reads.reads.length;
				if (reads.checks !== null) {
					checksRan = true;
					summary.checks = reads.checks.error === null ? "passed" : "failed";
				}
			}

			// 7. Names.
			const names = await step("names", () => resolveNames(client, db, { now: now() }));
			summary.names_resolved = names.resolved.length;
			summary.names_failed = names.failed ? `${names.failed.address}: ${names.failed.error}` : null;

			summary.outcome = atF ? "synced" : "partial";
		}
	} catch (caught) {
		error = caught instanceof StepError ? caught : new StepError("sync", caught);
		summary.outcome = "failed";
		summary.error = error.message.slice(0, MAX_ERROR_LENGTH);
	}
	if (unchanged) summary.outcome = "unchanged";
	summary.cursor = cursor;
	summary.behind = pin === null || cursor === null ? null : Math.max(0, pin.number - cursor);

	// 8. Record and release, in one UPDATE that only applies while this run holds the lease.
	try {
		if (unchanged || pin === null) {
			// Nothing new: an unmoved F leaves everything but the lease; a failed pin records only its error.
			const statement =
				error === null
					? db.prepare("UPDATE sync_state SET lease_until = NULL WHERE lease_until = ?1").bind(lease)
					: db.prepare("UPDATE sync_state SET last_error = ?1, lease_until = NULL WHERE lease_until = ?2").bind(summary.error, lease);
			await statement.run();
		} else {
			// cursor_hash follows the cursor only when this run moved it.
			const moved = cursor !== summary.cursor_before;
			await db
				.prepare(
					`UPDATE sync_state SET
						cursor_block = ?1,
						cursor_hash = CASE WHEN ?2 = 1 THEN ?3 ELSE cursor_hash END,
						synced_at = CASE WHEN ?4 IS NULL THEN ?5 ELSE synced_at END,
						last_error = CASE
							WHEN ?4 IS NOT NULL THEN ?4
							WHEN ?6 = 1 THEN last_error
							WHEN checks_pending = 1 AND last_error LIKE ?7 THEN last_error
							ELSE NULL END,
						lease_until = NULL
					WHERE lease_until = ?8`,
				)
				.bind(cursor, moved ? 1 : 0, cursorHash, summary.error, now(), checksRan ? 1 : 0, `${CHECK_FAILURE_PREFIX}%`, lease)
				.run();
		}
	} catch (recordError) {
		summary.outcome = "failed";
		summary.error = (summary.error ? `${summary.error}; ` : "") + `record: ${errorMessage(recordError)}`;
	}
	return emit();
}
