// RPC providers and their capabilities (docs/PLAN.md §4 Providers).
//
// RPC_URLS is a comma-separated list in order of preference. Capabilities
// are attached in code, by hostname, from the plan's Providers table
// (measured 2026-12-07); configuration carries only the URLs.

export interface ProviderCapabilities {
	/** Short name for logs and errors. */
	name: string;
	/**
	 * How far back from head the provider serves `eth_getLogs`, in blocks;
	 * null for full history.
	 */
	logHistoryBlocks: number | null;
	/**
	 * Largest `eth_getLogs` block range the provider accepts; null when it is
	 * not fixed (unknown or variable, so the caller's halving finds it).
	 */
	logRangeLimit: number | null;
	/**
	 * How far behind head the provider serves state, in blocks; null for an
	 * archive node.
	 */
	stateHistoryBlocks: number | null;
}

export interface Provider {
	url: string;
	host: string;
	capabilities: ProviderCapabilities;
}

export const PUBLICNODE_HOST = "ethereum-rpc.publicnode.com";
export const POCKET_HOST = "eth.api.pocket.network";
export const MEV_BLOCKER_HOST = "rpc.mevblocker.io";
export const BLOCKPI_HOST = "ethereum.public.blockpi.network";

/** The §4 Providers table, keyed by hostname. */
export const KNOWN_PROVIDERS: Readonly<Record<string, ProviderCapabilities>> = {
	[PUBLICNODE_HOST]: { name: "PublicNode", logHistoryBlocks: 10_000, logRangeLimit: null, stateHistoryBlocks: 100 },
	[POCKET_HOST]: { name: "Pocket", logHistoryBlocks: null, logRangeLimit: null, stateHistoryBlocks: null },
	[MEV_BLOCKER_HOST]: { name: "MEV Blocker", logHistoryBlocks: null, logRangeLimit: 10_000, stateHistoryBlocks: null },
	[BLOCKPI_HOST]: { name: "BlockPI", logHistoryBlocks: null, logRangeLimit: 5_000, stateHistoryBlocks: 128 },
};

/**
 * A provider not in the table: assumed to have full log history, an
 * unknown range limit and archive state. A wrong assumption shows up as a
 * failed call, which falls back to the next provider.
 */
function unknownProvider(host: string): ProviderCapabilities {
	return { name: host, logHistoryBlocks: null, logRangeLimit: null, stateHistoryBlocks: null };
}

export function capabilitiesFor(url: string): ProviderCapabilities {
	const host = new URL(url).hostname.toLowerCase();
	return KNOWN_PROVIDERS[host] ?? unknownProvider(host);
}

/** Parses RPC_URLS into providers, keeping their order. */
export function parseRpcUrls(value: string): Provider[] {
	const providers = value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "")
		.map((url) => {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				throw new Error(`RPC_URLS: not a URL: ${url}`);
			}
			if (parsed.protocol !== "https:") throw new Error(`RPC_URLS: not an https URL: ${url}`);
			return { url, host: parsed.hostname.toLowerCase(), capabilities: capabilitiesFor(url) };
		});
	if (providers.length === 0) throw new Error("RPC_URLS: no providers");
	return providers;
}

/** Whether the provider can serve logs for a range starting at `fromBlock`. */
export function canServeLogs(provider: Provider, fromBlock: number, head: number): boolean {
	const window = provider.capabilities.logHistoryBlocks;
	return window === null || head - fromBlock <= window;
}

/** The provider's fixed `eth_getLogs` range limit, or null when it has none. */
export function logRangeLimit(provider: Provider): number | null {
	return provider.capabilities.logRangeLimit;
}

/** Whether the provider can serve state at `block`. */
export function canServeState(provider: Provider, block: number, head: number): boolean {
	const window = provider.capabilities.stateHistoryBlocks;
	return window === null || head - block <= window;
}
