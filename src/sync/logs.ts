// Log fetching (docs/PLAN.md §4 Sync step 2, §4 Providers, §8 "One RPC
// down").
//
// A chunk is a block range fetched with one eth_getLogs request from one
// provider: the first in RPC_URLS that can serve the range (PublicNode only
// within its recent window). If that provider fails, the next capable one is
// tried; if every capable provider fails, the chunk fails and nothing is
// returned. The request is filtered by address and topic0 only: the watch
// list and the PluginSetupProcessor addresses, and the union of their
// tracked topic0s. The exact selection (watch-list topics on watch-list
// addresses; the PluginSetupProcessor's events only where the indexed `dao`
// is ours, at topic 2 or topic 1 by event) is then applied to the answer, so
// logs of other DAOs' installations are dropped before they are stored.
// Ranges start at 5,000 blocks and halve on a range error. Every block that
// has logs gets its timestamp from one eth_getBlockByNumber call, with the
// same fallback order.

import type { AbiEvent, Hex } from "viem";
import { z } from "zod";
import { DAO_ADDRESS, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "./dao";
import { EVENTS_BY_TOPIC, type EventSource, type RpcLog, SOURCE_TOPICS, rpcLog, topicsFor } from "./events";
import { type Provider, canServeLogs } from "./providers";
import { type RpcClient, RpcError, blockNumber, hash32 } from "./rpc";

/** The first range tried for each run's chunks, in blocks. */
export const INITIAL_CHUNK_BLOCKS = 5_000;

/** About a day. A provider is not expected to be further behind than this. */
const RECENT_BLOCKS = 7_200;

/** A log with its block's timestamp, ready for `events.time` (Unix seconds). */
export type TimedLog = RpcLog & { time: number };

export interface LogChunk {
	fromBlock: number;
	toBlock: number;
	/** Sorted by (blockNumber, logIndex). */
	logs: TimedLog[];
	/** Host of the provider that served the logs. */
	provider: string;
	/** The range size that worked; pass it to the next chunk. */
	size: number;
}

/** No provider can serve the range, or every capable provider failed. */
export class LogFetchError extends Error {
	override readonly name = "LogFetchError";

	constructor(
		message: string,
		/** Each provider's failure, in order. */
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
 * PublicNode's and Pocket's answer when the range ends after their newest
 * block. Asking such a provider for less doesn't help; another one may have
 * the blocks.
 */
const BEHIND_ERROR = /beyond (the )?(current )?head/i;

/**
 * Whether an error means the range (or its result) is too large for the
 * provider, so a smaller range may succeed. Rate limits, request quotas and a
 * provider that is behind are not.
 */
export function isRangeError(error: RpcError): boolean {
	if (error.kind === "too_large") return true;
	if (error.kind !== "rpc") return false;
	if (BUDGET_ERROR.test(error.message) || BEHIND_ERROR.test(error.message)) return false;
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
 * halving the size on a range error. Throws LogFetchError when no provider
 * can serve the range or every capable provider fails.
 */
export async function fetchChunk(client: RpcClient, request: ChunkRequest): Promise<LogChunk> {
	const { fromBlock, toBlock, head } = request;
	if (toBlock < fromBlock) throw new RangeError(`empty range ${fromBlock}..${toBlock}`);
	const filters = chunkFilters(request.watch, { pluginSetupProcessor: request.pluginSetupProcessor });
	let size = Math.max(1, Math.floor(request.size ?? INITIAL_CHUNK_BLOCKS));

	for (;;) {
		const end = Math.min(toBlock, fromBlock + size - 1);
		const outcome = await rangeLogs(client, filters, fromBlock, end, head);
		if (outcome.kind === "range") {
			size = Math.max(1, Math.floor(size / 2));
			continue;
		}
		const logs = await withTimestamps(client, outcome.logs, head);
		return { fromBlock, toBlock: end, logs, provider: outcome.provider, size };
	}
}

/**
 * Yields chunks covering `fromBlock` to `toBlock` in order. A size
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
 * list in it (§4 Sync step 2, Discovery), the same way. Returns the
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

type RangeOutcome = { kind: "ok"; logs: RpcLog[]; provider: string } | { kind: "range" };

/** The providers that can serve logs from `fromBlock`, in RPC_URLS order. */
export function logProviders(providers: readonly Provider[], fromBlock: number, head: number): Provider[] {
	return providers.filter((provider) => canServeLogs(provider, fromBlock, head));
}

/**
 * The range's logs from the first capable provider that answers. A range
 * error ends the attempt so the caller can halve the range; any other failure
 * moves on to the next capable provider.
 */
async function rangeLogs(client: RpcClient, filters: readonly LogFilter[], from: number, to: number, head: number): Promise<RangeOutcome> {
	const candidates = logProviders(client.providers, from, head);
	if (candidates.length === 0) {
		throw new LogFetchError(`eth_getLogs ${from}..${to}: no provider can serve this range`);
	}
	const failures: RpcError[] = [];
	for (const provider of candidates) {
		try {
			return { kind: "ok", logs: await providerLogs(client, provider, filters, from, to, head), provider: provider.host };
		} catch (error) {
			if (!(error instanceof RpcError)) throw error;
			// A single block can't be made smaller, so that is a failure like any other.
			if (isRangeError(error) && from < to) return { kind: "range" };
			failures.push(error);
		}
	}
	const detail = failures.map((failure) => failure.message).join("; ");
	throw new LogFetchError(`eth_getLogs ${from}..${to}: every provider failed: ${detail}`, failures);
}

/**
 * One provider's logs for the selection filters: one eth_getLogs request
 * with their union, then only the logs one of them matches, deduplicated and
 * sorted. Near `head` the provider must also have the range's last block: MEV Blocker, for
 * one, answers a range it doesn't have yet with no logs instead of an error,
 * and the sync would move past events it never saw.
 */
async function providerLogs(client: RpcClient, provider: Provider, filters: readonly LogFilter[], from: number, to: number, head: number): Promise<RpcLog[]> {
	const request = requestFilter(filters);
	const params = [{ fromBlock: hex(from), toBlock: hex(to), address: request.address, topics: request.topics }];
	const logs = await client.callOn(provider, "eth_getLogs", params, logsResult);
	if (head - to < RECENT_BLOCKS) await client.callOn(provider, "eth_getBlockByNumber", [hex(to), false], blockHeader);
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
 * logs, from the first capable provider that answers. The returned block
 * hash must equal the logs' block hash, which ties the timestamp to the
 * block the logs came from.
 */
async function withTimestamps(client: RpcClient, logs: readonly RpcLog[], head: number): Promise<TimedLog[]> {
	const blocks = new Map<number, Hex>();
	for (const log of logs) blocks.set(log.blockNumber, log.blockHash);
	const times = new Map<number, number>();
	for (const [number, hash] of blocks) {
		const schema = blockHeader.refine((block) => block.number === number && block.hash === hash, "block number or hash differs from the logs");
		const block = await client.call("eth_getBlockByNumber", [hex(number), false], schema, {
			capable: (provider) => canServeLogs(provider, number, head),
		});
		times.set(number, block.timestamp);
	}
	return logs.map((log) => ({ ...log, time: times.get(log.blockNumber) as number }));
}
