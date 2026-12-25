// sync(): the cron-driven run, every 12 hours (docs/PLAN.md §4 Sync steps
// 1–7, §2 "Why a plain cron", §8 Failure behaviour).
//
//  1. Pin the finalized block `F`.
//  2. Logs from `cursor + 1` to `F` in chunks (logs.ts), with the watch list
//     recomputed from the stored events (discovery.ts). Each chunk with
//     events is written with the new cursor in one D1 batch(), so events and
//     cursor never disagree. A chunk with no events writes nothing: its
//     cursor is carried to the next write (the next chunk with events, or the
//     record in step 7).
//  3. Metadata for every stored CID not yet in `metadata` (ipfs.ts).
//  4. Rebuild when the stored `rebuild_version` is older than the code's or
//     this run stored new metadata. A chunk batch that stores events sets
//     `rebuild_version = 0` in the same batch, so "this run stored events" is
//     durable: a run that dies between a chunk and its rebuild leaves the
//     version at 0 and the next run rebuilds. The rebuild (apply.ts) replaces
//     the derived tables and the open proposals, and writes the code's
//     version, in its own single batch. Storing a metadata row sets
//     `rebuild_version = 0` in the same batch too (ipfs.ts), so new metadata
//     is as durable a trigger as new events.
//  5. Archive (archive.ts), only once the cursor has reached `F`: a run that
//     is still backfilling skips it.
//  6. ENS names (ens.ts).
//  7. Record the cursor, `last_run_at` and `last_error`, in one UPDATE.
//
// Any error stops the run at that step; step 7 still runs and records it.
// Each run emits exactly one structured log line (JSON on console.log).
//
// Choices the plan leaves open:
// - `last_run_at` is the wall-clock time the run started; every run writes it.
// - `last_error` is the failing step and its message, NULL after a run
//   without errors.
// - A run starts at most MAX_CHUNKS_PER_RUN chunks and starts none after
//   LOG_BUDGET_SECONDS, so a long backfill spreads over several runs.

import { REBUILD_VERSION, derive, loadArchived, loadEvents, loadMetadata, rebuildStatements } from "./apply";
import { archive } from "./archive";
import { DAO_CREATION_BLOCK } from "./dao";
import { DISCOVERY_EVENTS, type Discovery, type TimedEvent, discover, discoverChunk, watchAddresses } from "./discovery";
import { resolveNames } from "./ens";
import { type FetchFn, errorMessage } from "./fetch";
import { METADATA_EVENTS, fetchMetadata, metadataCids, parseGateways } from "./ipfs";
import { INITIAL_CHUNK_BLOCKS, fetchChunk } from "./logs";
import { type Pin, RpcClient } from "./rpc";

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
	/** Most ENS lookups; defaults to ENS_MAX_PER_RUN. */
	nameLimit?: number;
	/** Wait when an Ethereum provider limits requests, instead of moving on to the next one. */
	waitOutRateLimits?: boolean;
	/** Receives the run's one log line; defaults to console.log. */
	log?: (line: string) => void;
}

export type SyncOutcome =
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
	/** Proposals archived; null when step 5 did not run. */
	archived: number | null;
	names_resolved: number;
	names_failed: string | null;
	/** Outbound requests made (RPC, IPFS and ENS). */
	requests: number;
	duration_ms: number;
	error: string | null;
}

interface StateRow {
	cursor_block: number | null;
	rebuild_version: number;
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

/** Runs §4 steps 1–7 once. Never throws: failures are recorded in `last_error` and the log line. */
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
		archived: null,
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

	const runStart = now();
	let state: StateRow;
	try {
		const row = await db.prepare("SELECT cursor_block, rebuild_version FROM sync_state").first<StateRow>();
		if (row === null) throw new Error("no sync_state row");
		state = row;
	} catch (error) {
		summary.error = `state: ${errorMessage(error)}`;
		return emit();
	}
	let storedVersion = state.rebuild_version;
	let cursor = state.cursor_block;
	summary.cursor_before = cursor;

	const client = RpcClient.fromEnv(env, { fetch: countedFetch, waitOutRateLimits: options.waitOutRateLimits });
	let pin: Pin | null = null;

	try {
		// 1. Pin.
		pin = await step("pin", () => client.pin());
		const F = pin.number;
		summary.pin = F;

		// 2. Logs.
		let from = cursor === null ? DAO_CREATION_BLOCK : cursor + 1;
		let size = INITIAL_CHUNK_BLOCKS;
		let discovery: Discovery | null = null;
		while (from <= F) {
			if (summary.chunks >= maxChunks || now() - runStart >= LOG_BUDGET_SECONDS) break;
			const chunkFrom = from;
			const written = await step("logs", async () => {
				discovery ??= discover(await discoveryEvents(db));
				const chunk = await fetchChunk(client, { fromBlock: chunkFrom, toBlock: F, head: F, watch: watchAddresses(discovery), size });
				const result = await discoverChunk(client, discovery, chunk, F);
				let inserted = 0;
				if (result.events.length > 0) {
					const results = await db.batch([
						...result.events.map((e) => db.prepare(INSERT_EVENT).bind(e.block, e.time, e.log_index, e.tx, e.address, e.name, e.args, e.topics, e.data)),
						db.prepare("UPDATE sync_state SET cursor_block = ?, rebuild_version = 0").bind(chunk.toBlock),
					]);
					for (const r of results.slice(0, -1)) inserted += r.meta.changes;
					storedVersion = 0;
				}
				discovery = result.discovery;
				size = chunk.size;
				return { toBlock: chunk.toBlock, inserted };
			});
			summary.chunks++;
			summary.events += written.inserted;
			cursor = written.toBlock;
			from = written.toBlock + 1;
		}
		const atF = cursor !== null && cursor >= F;

		// 3. Metadata.
		const metadata = await step("metadata", async () =>
			fetchMetadata(db, await storedCids(db), { gateways: parseGateways(env.IPFS_GATEWAYS), fetch: countedFetch, now }),
		);
		summary.metadata_stored = metadata.stored.length;
		summary.metadata_pending = metadata.pending.length;
		if (metadata.newMetadata) storedVersion = 0;

		// 4. Rebuild: the derived tables and the open proposals.
		if (storedVersion < rebuildVersion) {
			await step("rebuild", async () => {
				const [events, stored, archived] = await Promise.all([loadEvents(db), loadMetadata(db), loadArchived(db)]);
				const derived = derive(events, stored, archived);
				await db.batch([...rebuildStatements(db, derived), db.prepare("UPDATE sync_state SET rebuild_version = ?").bind(rebuildVersion)]);
			});
			storedVersion = rebuildVersion;
			summary.rebuilt = true;
		}

		// 5. Archive, once the cursor has reached F.
		if (atF) {
			const pinned = pin;
			summary.archived = await step("archive", () => archive(client, db, pinned));
		}

		// 6. Names.
		const names = await step("names", () => resolveNames(client, db, { now: now(), limit: options.nameLimit }));
		summary.names_resolved = names.resolved.length;
		summary.names_failed = names.failed ? `${names.failed.address}: ${names.failed.error}` : null;

		summary.outcome = atF ? "synced" : "partial";
	} catch (caught) {
		const error = caught instanceof StepError ? caught : new StepError("sync", caught);
		summary.outcome = "failed";
		summary.error = error.message.slice(0, MAX_ERROR_LENGTH);
	}
	summary.cursor = cursor;
	summary.behind = pin === null || cursor === null ? null : Math.max(0, pin.number - cursor);

	// 7. Record.
	try {
		await db.prepare("UPDATE sync_state SET cursor_block = ?, last_run_at = ?, last_error = ?").bind(cursor, runStart, summary.error).run();
	} catch (recordError) {
		summary.outcome = "failed";
		summary.error = (summary.error ? `${summary.error}; ` : "") + `record: ${errorMessage(recordError)}`;
	}
	return emit();
}
