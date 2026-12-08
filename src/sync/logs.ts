// Verified log fetching (docs/PLAN.md §4 Sync step 3, §4 Providers, §8 "Two
// providers disagree").
//
// A chunk is a block range fetched with eth_getLogs from two providers that
// can serve it, with one eth_getLogs request per provider (§4: an idle run is
// the pin plus one empty log range from each of two providers). The request
// is filtered by address and topic0 only: the watch list and the
// PluginSetupProcessor addresses, and the union of their tracked topic0s. The
// exact selection (watch-list topics on watch-list addresses; the
// PluginSetupProcessor's events only where the indexed `dao` is ours, at
// topic 2 or topic 1 by event) is then applied to the answer, so logs of
// other DAOs' installations are dropped before hashing and storing. Each
// provider's kept logs are reduced to a canonical form and
// hashed with SHA-256; the chunk is returned only when the two hashes agree.
// Ranges start at 5,000 blocks and halve on a range error, when a range error
// left fewer than two providers answering; every capable provider is tried
// first. Every block that
// has logs gets its timestamp from one eth_getBlockByNumber call.
//
// Canonical form (the plan names the fields, not the encoding): the logs
// sorted by (blockNumber, logIndex), each as the JSON array
// [blockHash, logIndex, transactionHash, address, topics, data], with every
// hex value lowercase 0x and logIndex a decimal JSON number, in a JSON array
// with no whitespace. The hash is lowercase 0x hex. Key order and hex case in
// the providers' raw JSON therefore do not change it.

import type { AbiEvent, Hex } from "viem";
import { z } from "zod";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "./dao";
import { EVENTS_BY_TOPIC, type EventSource, type RpcLog, SOURCE_TOPICS, rpcLog, topicsFor } from "./events";
import { PUBLICNODE_HOST, type Provider, canServeLogs } from "./providers";
import { type RpcClient, RpcError, blockNumber, hash32 } from "./rpc";

/** The first range tried for each run's chunks, in blocks. */
export const INITIAL_CHUNK_BLOCKS = 5_000;

/** The number of providers that must agree on a chunk. */
export const REQUIRED_PROVIDERS = 2;

/** A log with its block's timestamp, ready for `events.time` (Unix seconds). */
export type TimedLog = RpcLog & { time: number };

export interface LogChunk {
	fromBlock: number;
	toBlock: number;
	/** Sorted by (blockNumber, logIndex). */
	logs: TimedLog[];
	/** SHA-256 of the canonical logs both providers returned. */
	hash: Hex;
	/** Hosts of the two providers that agreed. */
	providers: [string, string];
	/** The range size that worked; pass it to the next chunk. */
	size: number;
}

export type LogFetchFailure =
	/** Two providers returned different logs for the same range. */
	| "mismatch"
	/** Fewer than two providers can serve the range, or fewer than two answered. */
	| "providers"
	/** A range error persisted down to a single block. */
	| "range";

export class LogFetchError extends Error {
	override readonly name = "LogFetchError";

	constructor(
		readonly kind: LogFetchFailure,
		message: string,
		/** The provider failures behind a "providers" or "range" error. */
		readonly attempts: readonly RpcError[] = [],
	) {
		super(message);
	}
}

/** One eth_getLogs filter, without the block range. */
export interface LogFilter {
	address: Hex[];
	/** topics[0] is the topic0 list; later positions are a value or null. */
	topics: (Hex[] | Hex | null)[];
}

/** The topic0s tracked on watch-list addresses: every source except the PluginSetupProcessor. */
export const WATCH_SOURCES = ["dao", "plugin", "multisig", "tokenVoting", "token", "condition"] as const satisfies readonly EventSource[];
export const WATCH_TOPICS: readonly Hex[] = topicsFor(WATCH_SOURCES);

/** An address as a 32-byte topic. */
export function addressTopic(address: Hex): Hex {
	return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

/**
 * The PluginSetupProcessor filters, one per position of the indexed `dao`
 * parameter: InstallationPrepared indexes `sender` first, so its `dao` is
 * topic 2, while the applied events have it at topic 1. Derived from the
 * vendored ABI.
 */
export function pluginSetupProcessorFilters(dao: Hex = DAO_ADDRESS): LogFilter[] {
	const byPosition = new Map<number, Hex[]>();
	for (const topic0 of SOURCE_TOPICS.pluginSetupProcessor) {
		const event = EVENTS_BY_TOPIC.get(topic0) as AbiEvent;
		const indexed = event.inputs.filter((input) => input.indexed);
		const position = indexed.findIndex((input) => input.name === "dao") + 1;
		if (position === 0) throw new Error(`${event.name} has no indexed dao`);
		byPosition.set(position, [...(byPosition.get(position) ?? []), topic0]);
	}
	return [...byPosition].map(([position, topic0s]) => {
		const topics: LogFilter["topics"] = [topic0s];
		for (let i = 1; i < position; i++) topics.push(null);
		topics.push(addressTopic(dao));
		return { address: [PLUGIN_SETUP_PROCESSOR_ADDRESS], topics };
	});
}

/**
 * The selection for one chunk: the watch list (if any) and the
 * PluginSetupProcessor. Logs are kept when they match one of these; the
 * request sent to a provider is their union (requestFilter).
 */
export function chunkFilters(watch: readonly Hex[], options: { pluginSetupProcessor?: boolean } = {}): LogFilter[] {
	const filters: LogFilter[] = [];
	const addresses = [...new Set(watch.map((address) => address.toLowerCase() as Hex))];
	if (addresses.length > 0) filters.push({ address: addresses, topics: [[...WATCH_TOPICS]] });
	if (options.pluginSetupProcessor ?? true) filters.push(...pluginSetupProcessorFilters());
	return filters;
}

/**
 * The one eth_getLogs filter that covers every selection filter: the union
 * of their addresses and of their topic0 lists, with no later topic. It can
 * return logs no selection filter matches; matchesFilter drops those.
 */
export function requestFilter(filters: readonly LogFilter[]): LogFilter {
	const addresses = new Set<Hex>();
	const topic0s = new Set<Hex>();
	for (const filter of filters) {
		for (const address of filter.address) addresses.add(address.toLowerCase() as Hex);
		const first = filter.topics[0];
		if (first === null || first === undefined) throw new Error("every log filter names its topic0s");
		for (const topic of Array.isArray(first) ? first : [first]) topic0s.add(topic.toLowerCase() as Hex);
	}
	return { address: [...addresses], topics: [[...topic0s]] };
}

/** Whether a log matches a filter as a node evaluates it (address, then each topic position). */
export function matchesFilter(log: Pick<RpcLog, "address" | "topics">, filter: LogFilter): boolean {
	if (!filter.address.some((address) => address.toLowerCase() === log.address.toLowerCase())) return false;
	return filter.topics.every((wanted, i) => {
		if (wanted === null) return true;
		const topic = log.topics[i]?.toLowerCase();
		return (Array.isArray(wanted) ? wanted : [wanted]).some((w) => w.toLowerCase() === topic);
	});
}

/** The canonical serialization that is hashed; see the top of this file. */
export function canonicalLogs(logs: readonly RpcLog[]): string {
	return JSON.stringify(
		sortLogs(logs).map((log) => [
			log.blockHash.toLowerCase(),
			log.logIndex,
			log.transactionHash.toLowerCase(),
			log.address.toLowerCase(),
			log.topics.map((topic) => topic.toLowerCase()),
			log.data.toLowerCase(),
		]),
	);
}

/** SHA-256 over the canonical serialization, as lowercase 0x hex. */
export async function hashLogs(logs: readonly RpcLog[]): Promise<Hex> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalLogs(logs)));
	return `0x${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function sortLogs<T extends RpcLog>(logs: readonly T[]): T[] {
	return [...logs].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

/**
 * Messages that name a request budget (rate limits, daily or monthly
 * request quotas, credits) rather than the size of the range. A smaller
 * range does not help with these, so they are ordinary provider failures.
 */
const BUDGET_ERROR = /\brate\b|rate[- ]?limit|quota|daily|monthly|per (second|minute|hour|day|month)|requests? limit|requests? per|too many requests|credits?\b|capacity|throttl/i;

/**
 * Whether an error means the range (or its result) is too large for the
 * provider, so a smaller range may succeed. Rate limits and request quotas
 * are not.
 */
export function isRangeError(error: RpcError): boolean {
	if (error.kind === "too_large") return true;
	if (error.kind !== "rpc") return false;
	if (BUDGET_ERROR.test(error.message)) return false;
	return error.code === -32005 || /range|limit|too many|too large|exceed|more than|max/i.test(error.message);
}

const logsResult = z.array(rpcLog);
const blockHeader = z.object({ number: blockNumber, hash: hash32, timestamp: blockNumber });

const hex = (value: number): Hex => `0x${value.toString(16)}`;

export interface ChunkRequest {
	fromBlock: number;
	/** The last block to fetch; the chunk may end earlier. */
	toBlock: number;
	/** The pinned block `F`; decides which providers can serve the range. */
	head: number;
	/** Watch-list addresses (§4 Discovery decides them). */
	watch: readonly Hex[];
	/** Range size to try first; defaults to INITIAL_CHUNK_BLOCKS. */
	size?: number;
	/** Include the PluginSetupProcessor filters; default true. */
	pluginSetupProcessor?: boolean;
}

/**
 * Fetches the chunk starting at `fromBlock`, at most `size` blocks long,
 * halving the size on a range error. Throws LogFetchError when two providers
 * disagree, fewer than two can answer, or the range cannot shrink further.
 */
export async function fetchChunk(client: RpcClient, request: ChunkRequest): Promise<LogChunk> {
	const { fromBlock, toBlock, head } = request;
	if (toBlock < fromBlock) throw new RangeError(`empty range ${fromBlock}..${toBlock}`);
	const filters = chunkFilters(request.watch, { pluginSetupProcessor: request.pluginSetupProcessor });
	let size = Math.max(1, Math.floor(request.size ?? INITIAL_CHUNK_BLOCKS));

	for (;;) {
		const end = Math.min(toBlock, fromBlock + size - 1);
		const outcome = await fetchVerified(client, filters, fromBlock, end, head);
		if (outcome.kind === "range") {
			if (size === 1) {
				throw new LogFetchError("range", `eth_getLogs: range error on a single block ${fromBlock}`, [outcome.error]);
			}
			size = Math.max(1, Math.floor(size / 2));
			continue;
		}
		const logs = await withTimestamps(client, outcome.logs, outcome.providers, head);
		return { fromBlock, toBlock: end, logs, hash: outcome.hash, providers: outcome.providers, size };
	}
}

/**
 * Yields verified chunks covering `fromBlock` to `toBlock` in order. A size
 * that had to shrink stays shrunk for the following chunks.
 */
export async function* logChunks(client: RpcClient, request: ChunkRequest): AsyncGenerator<LogChunk> {
	let from = request.fromBlock;
	let size = request.size ?? INITIAL_CHUNK_BLOCKS;
	while (from <= request.toBlock) {
		const chunk = await fetchChunk(client, { ...request, fromBlock: from, size });
		yield chunk;
		size = chunk.size;
		from = chunk.toBlock + 1;
	}
}

/**
 * Fetches the same block range again for addresses that joined the watch
 * list in it (§4 Sync step 3, Discovery), verified the same way. Returns the
 * logs of exactly `fromBlock` to `toBlock`, in several sub-chunks if a range
 * error forces it. The PluginSetupProcessor filters are not repeated.
 */
export async function refetchChunk(
	client: RpcClient,
	request: { fromBlock: number; toBlock: number; head: number; addresses: readonly Hex[]; size?: number },
): Promise<TimedLog[]> {
	if (request.addresses.length === 0) return [];
	const logs: TimedLog[] = [];
	for await (const chunk of logChunks(client, {
		fromBlock: request.fromBlock,
		toBlock: request.toBlock,
		head: request.head,
		watch: request.addresses,
		size: request.size ?? request.toBlock - request.fromBlock + 1,
		pluginSetupProcessor: false,
	})) {
		logs.push(...chunk.logs);
	}
	return logs;
}

type Verified =
	| { kind: "ok"; logs: RpcLog[]; hash: Hex; providers: [string, string] }
	| { kind: "range"; error: RpcError };

/**
 * The providers that can serve logs from `fromBlock`, PublicNode first (it
 * only serves the last ~10,000 blocks, so it drops out for older ranges),
 * then RPC_URLS order.
 */
export function logProviders(providers: readonly Provider[], fromBlock: number, head: number): Provider[] {
	const capable = providers.filter((provider) => canServeLogs(provider, fromBlock, head));
	const isPublicNode = (provider: Provider) => provider.host === PUBLICNODE_HOST;
	return [...capable.filter(isPublicNode), ...capable.filter((provider) => !isPublicNode(provider))];
}

async function fetchVerified(client: RpcClient, filters: readonly LogFilter[], from: number, to: number, head: number): Promise<Verified> {
	const candidates = logProviders(client.providers, from, head);
	if (candidates.length < REQUIRED_PROVIDERS) {
		throw new LogFetchError(
			"providers",
			`eth_getLogs ${from}..${to}: ${candidates.length} provider(s) can serve this range, ${REQUIRED_PROVIDERS} are required`,
		);
	}

	const answers: { host: string; logs: RpcLog[]; hash: Hex }[] = [];
	const failures: RpcError[] = [];
	for (const provider of candidates) {
		if (answers.length === REQUIRED_PROVIDERS) break;
		try {
			const logs = await providerLogs(client, provider, filters, from, to);
			answers.push({ host: provider.host, logs, hash: await hashLogs(logs) });
		} catch (error) {
			if (!(error instanceof RpcError)) throw error;
			// A range error from one provider does not stop the others: two
			// that can serve the range are enough (§4 Providers, §8 "One RPC
			// down"). The range halves only when fewer than two answered.
			failures.push(error);
		}
	}
	if (answers.length < REQUIRED_PROVIDERS) {
		const rangeError = failures.find(isRangeError);
		if (rangeError) return { kind: "range", error: rangeError };
		const detail = failures.map((failure) => failure.message).join("; ");
		throw new LogFetchError("providers", `eth_getLogs ${from}..${to}: fewer than ${REQUIRED_PROVIDERS} providers answered: ${detail}`, failures);
	}
	const [a, b] = answers as [(typeof answers)[0], (typeof answers)[0]];
	if (a.hash !== b.hash) {
		throw new LogFetchError("mismatch", `eth_getLogs ${from}..${to}: ${a.host} returned ${a.hash}, ${b.host} returned ${b.hash}`);
	}
	return { kind: "ok", logs: a.logs, hash: a.hash, providers: [a.host, b.host] };
}

/**
 * One provider's logs for the selection filters: one eth_getLogs request
 * with their union, then only the logs one of them matches, deduplicated and
 * sorted.
 */
async function providerLogs(client: RpcClient, provider: Provider, filters: readonly LogFilter[], from: number, to: number): Promise<RpcLog[]> {
	const request = requestFilter(filters);
	const params = [{ fromBlock: hex(from), toBlock: hex(to), address: request.address, topics: request.topics }];
	const logs = await client.callOn(provider, "eth_getLogs", params, logsResult);
	const byPosition = new Map<string, RpcLog>();
	for (const log of logs) {
		if (log.blockNumber < from || log.blockNumber > to || log.removed === true) {
			throw new RpcError("invalid", `${provider.capabilities.name} eth_getLogs: log outside ${from}..${to} or removed`, provider.host);
		}
		if (filters.some((filter) => matchesFilter(log, filter))) byPosition.set(`${log.blockNumber}:${log.logIndex}`, log);
	}
	return sortLogs([...byPosition.values()]);
}

/**
 * Adds each log's block timestamp: one eth_getBlockByNumber per block with
 * logs, asked of the providers that agreed on the logs first (then any other
 * provider that can serve the range). The returned block hash must equal the
 * hash both providers reported for the logs, which ties the timestamp to the
 * verified block.
 */
async function withTimestamps(client: RpcClient, logs: readonly RpcLog[], agreed: readonly string[], head: number): Promise<TimedLog[]> {
	const blocks = new Map<number, Hex>();
	for (const log of logs) blocks.set(log.blockNumber, log.blockHash);
	const times = new Map<number, number>();
	for (const [number, hash] of blocks) {
		const schema = blockHeader.refine((block) => block.number === number && block.hash === hash, "block number or hash differs from the logs");
		const block = await client.call("eth_getBlockByNumber", [hex(number), false], schema, {
			capable: (provider) => agreed.includes(provider.host) || canServeLogs(provider, number, head),
			prefer: (provider) => agreed.includes(provider.host),
		});
		times.set(number, block.timestamp);
	}
	return logs.map((log) => ({ ...log, time: times.get(log.blockNumber) as number }));
}
