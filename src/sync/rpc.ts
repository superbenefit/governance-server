// The RPC client (docs/PLAN.md §4 Providers, §4 Sync step 1, §8 "One RPC
// down"). Every chain call goes through it: one JSON-RPC request per
// provider attempt, bounded by a timeout and a size cap, the result
// validated by a Zod schema, and on any failure the next capable provider
// in RPC_URLS order is tried.
//
// A `null` result means the provider cannot answer (unknown block, pruned
// state), so it is a failure like any other and never reaches a caller as
// an empty value.

import { z } from "zod";
import { BoundedFetchError, type FetchFn, boundedFetch, errorMessage } from "./fetch";
import { PUBLICNODE_HOST, type Provider, parseRpcUrls } from "./providers";

/** Per-attempt timeout for one JSON-RPC call. */
export const RPC_TIMEOUT_MS = 10_000;
/** Largest JSON-RPC response accepted (a 5,000-block log range is far smaller). */
export const RPC_MAX_BYTES = 4 * 1024 * 1024;
/**
 * With `waitOutRateLimits`: the pause before a request that a provider refused
 * with HTTP 429 is sent again, and how often that is done. Together they are
 * longer than the one-minute window of Pocket's limit (60 requests a minute,
 * by its `x-ratelimit-*` headers, 2026-12-25).
 */
export const RATE_LIMIT_WAIT_MS = 20_000;
export const RATE_LIMIT_WAITS = 6;

export type RpcFailure =
	/** No complete response within the timeout. */
	| "timeout"
	/** The response exceeded the size cap and was not parsed. */
	| "too_large"
	/** Non-2xx status or a transport error. */
	| "http"
	/** A JSON-RPC error object. */
	| "rpc"
	/** Not JSON, not a JSON-RPC response, or the result failed its schema. */
	| "invalid"
	/** A `null` result, or (for the aggregate error) every provider failed. */
	| "unavailable";

export class RpcError extends Error {
	override readonly name = "RpcError";

	constructor(
		readonly kind: RpcFailure,
		message: string,
		/** The provider host for a single attempt; null for the aggregate. */
		readonly provider: string | null,
		/** The JSON-RPC error code when kind is "rpc". */
		readonly code?: number,
		/** For the aggregate error: each failed attempt, in order. */
		readonly attempts: readonly RpcError[] = [],
		/** The JSON-RPC error's `data` when kind is "rpc" (revert data for a reverted eth_call). */
		readonly data?: unknown,
	) {
		super(message);
	}
}

// Encodings shared by result schemas. Quantities are hex per the JSON-RPC
// spec; hashes are lowercased to match the D1 encoding (migrations/0001).
export const hexQuantity = z
	.string()
	.regex(/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/, "hex quantity")
	.transform((value) => BigInt(value));
export const blockNumber = hexQuantity.refine((value) => value <= BigInt(Number.MAX_SAFE_INTEGER), "block number").transform(Number);
export const hash32 = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/, "32-byte hash")
	.transform((value) => value.toLowerCase() as `0x${string}`);

const rpcResponse = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.number(), z.string(), z.null()]),
	result: z.unknown().optional(),
	error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});

const finalizedBlock = z.object({ number: blockNumber, hash: hash32, timestamp: blockNumber });

/** The pinned block `F`: every read in a sync run is at this block. */
export interface Pin {
	number: number;
	hash: `0x${string}`;
	/** Unix seconds. */
	timestamp: number;
}

export interface RpcClientOptions {
	timeoutMs?: number;
	maxBytes?: number;
	/** Injected in tests; defaults to the global fetch. */
	fetch?: FetchFn;
	/** Wait and ask again when a provider limits requests, instead of moving on to the next one. For the first load, which has time. */
	waitOutRateLimits?: boolean;
}

export interface CallOptions {
	/** Only providers this accepts are tried; defaults to all. */
	capable?: (provider: Provider) => boolean;
	/** Providers moved to the front, in RPC_URLS order; the rest follow. */
	prefer?: (provider: Provider) => boolean;
	/**
	 * An attempt error this accepts is final: it is thrown as is and no
	 * other provider is tried (a deterministic answer such as a revert).
	 */
	final?: (error: RpcError) => boolean;
}

export class RpcClient {
	readonly providers: readonly Provider[];
	private readonly timeoutMs: number;
	private readonly maxBytes: number;
	private readonly fetchFn: FetchFn | undefined;
	private readonly rateLimitWaits: number;
	private nextId = 1;

	constructor(providers: readonly Provider[], options: RpcClientOptions = {}) {
		if (providers.length === 0) throw new Error("RpcClient: no providers");
		this.providers = providers;
		this.timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
		this.maxBytes = options.maxBytes ?? RPC_MAX_BYTES;
		this.fetchFn = options.fetch;
		this.rateLimitWaits = options.waitOutRateLimits ? RATE_LIMIT_WAITS : 0;
	}

	/** A client for the RPC_URLS var. */
	static fromEnv(env: Pick<Env, "RPC_URLS">, options?: RpcClientOptions): RpcClient {
		return new RpcClient(parseRpcUrls(env.RPC_URLS), options);
	}

	/**
	 * Calls `method` on each capable provider in turn until one returns a
	 * result that passes `schema`. Throws an RpcError of kind "unavailable"
	 * listing every attempt when none does.
	 */
	async call<S extends z.ZodType>(
		method: string,
		params: readonly unknown[],
		schema: S,
		options: CallOptions = {},
	): Promise<z.output<S>> {
		const candidates = this.order(options);
		if (candidates.length === 0) {
			throw new RpcError("unavailable", `${method}: no provider can serve this request`, null);
		}
		const attempts: RpcError[] = [];
		for (const provider of candidates) {
			try {
				return await this.callOn(provider, method, params, schema);
			} catch (error) {
				if (!(error instanceof RpcError)) throw error;
				if (options.final?.(error)) throw error;
				attempts.push(error);
			}
		}
		const detail = attempts.map((attempt) => attempt.message).join("; ");
		throw new RpcError("unavailable", `${method}: every provider failed: ${detail}`, null, undefined, attempts);
	}

	/**
	 * One attempt on one provider, with no fallback. Throws an RpcError for
	 * a timeout, an oversized or invalid response, a JSON-RPC error or a
	 * `null` result.
	 */
	async callOn<S extends z.ZodType>(
		provider: Provider,
		method: string,
		params: readonly unknown[],
		schema: S,
	): Promise<z.output<S>> {
		const id = this.nextId++;
		const where = `${provider.capabilities.name} ${method}`;

		let text: string;
		try {
			text = await this.post(provider, JSON.stringify({ jsonrpc: "2.0", id, method, params }));
		} catch (error) {
			if (error instanceof BoundedFetchError) {
				const kind = error.kind === "network" ? "http" : error.kind;
				throw new RpcError(kind, `${where}: ${error.message}`, provider.host);
			}
			throw new RpcError("http", `${where}: ${errorMessage(error)}`, provider.host);
		}

		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			throw new RpcError("invalid", `${where}: response is not JSON`, provider.host);
		}
		const envelope = rpcResponse.safeParse(json);
		if (!envelope.success || envelope.data.id !== id) {
			throw new RpcError("invalid", `${where}: not a JSON-RPC response to this request`, provider.host);
		}
		const { error, result } = envelope.data;
		if (error !== undefined) {
			throw new RpcError("rpc", `${where}: ${error.code} ${error.message}`, provider.host, error.code, [], error.data);
		}
		if (result === null) {
			throw new RpcError("unavailable", `${where}: null result`, provider.host);
		}
		if (result === undefined) {
			throw new RpcError("invalid", `${where}: no result`, provider.host);
		}
		const parsed = schema.safeParse(result);
		if (!parsed.success) {
			throw new RpcError("invalid", `${where}: result failed validation: ${parsed.error.message}`, provider.host);
		}
		return parsed.data;
	}

	/** One request's response text. A request refused with HTTP 429 is sent again after a pause, `rateLimitWaits` times. */
	private async post(provider: Provider, body: string): Promise<string> {
		for (let waits = 0; ; waits++) {
			try {
				const response = await boundedFetch(
					provider.url,
					{ method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body },
					{ timeoutMs: this.timeoutMs, maxBytes: this.maxBytes, fetch: this.fetchFn },
				);
				return new TextDecoder().decode(response.body);
			} catch (error) {
				if (!(error instanceof BoundedFetchError) || error.status !== 429 || waits >= this.rateLimitWaits) throw error;
				await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAIT_MS));
			}
		}
	}

	/**
	 * Pins the `finalized` block (§4 Sync, step 1), PublicNode first, then
	 * the other providers in RPC_URLS order.
	 */
	async pin(): Promise<Pin> {
		return this.call("eth_getBlockByNumber", ["finalized", false], finalizedBlock, {
			prefer: (provider) => provider.host === PUBLICNODE_HOST,
		});
	}

	private order(options: CallOptions): Provider[] {
		const capable = options.capable ? this.providers.filter(options.capable) : [...this.providers];
		const prefer = options.prefer;
		if (!prefer) return capable;
		return [...capable.filter(prefer), ...capable.filter((provider) => !prefer(provider))];
	}
}
