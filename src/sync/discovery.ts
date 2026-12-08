// Discovery (docs/PLAN.md §4 "Discovery", §4 Sync step 3): which addresses
// the sync watches, and what each plugin of the DAO is.
//
// The watch list starts with the DAO at its creation block (the
// PluginSetupProcessor has its own filters in logs.ts) and grows from the
// events themselves:
//
// - `InstallationPrepared` (PluginSetupProcessor, our DAO) names a plugin, its
//   helpers and its plugin repo and version. The plugin and its helpers are
//   watched from that block.
// - `Granted` (the DAO) naming a condition contract adds the condition. A
//   condition's logs are back-filled from the DAO's creation block, not only
//   from the grant: its state is set up when it is created, which can be any
//   time before the grant and in an earlier chunk or run (sb.dao.eth's
//   execute condition logged `SelectorAllowed` in the TokenVoting prepare
//   transaction, four blocks before its `Granted`; a plugin installed by a
//   governed apply has its prepare and its grant in separate runs). Nothing
//   names a condition before its `Granted`, so the creation block is the
//   only safe lower bound; conditions join rarely, so the one-off cost of
//   the back-fill is accepted.
//
// The watch list only grows: an uninstalled plugin stays watched and keeps
// its history.
//
// A plugin is identified by looking up its repo and version in the vendored
// artifacts-hub address book. It is supported when that build is one the
// vendored ABIs cover (Admin 1.2, Multisig 1.3, TokenVoting 1.5); any other
// repo or build is unsupported from its prepare block. It is installed from
// `InstallationApplied` to `UninstallationApplied`. `UpdateApplied`, or an
// `Upgraded` to an implementation, that leaves it on a build without an ABI
// marks it unsupported from that block; that mark is never lifted.
//
// The state is a pure function of the events (in block and log order), so a
// run can recompute it from the stored `events` rows with discover(); nothing
// about it is persisted.

import type { Hex } from "viem";
import { addressBook } from "../../abi/addresses/mainnet";
import { FIXED_TARGETS, type TargetKind, decodeActions } from "./actions";
import { DAO_ADDRESS, DAO_CREATION_BLOCK, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "./dao";
import { type DecodedEvent, decodeLog } from "./events";
import { type LogChunk, type TimedLog, refetchChunk } from "./logs";
import type { RpcClient } from "./rpc";

/** The plugin kinds the vendored ABIs cover. */
export type PluginKind = "admin" | "multisig" | "tokenVoting";

/** A plugin build the vendored ABIs cover, by address-book slug. */
export interface SupportedBuild {
	slug: string;
	kind: PluginKind;
	release: number;
	build: number;
	/** Index in InstallationPrepared's helpers of the plugin's token, if it has one. */
	tokenHelper: number | null;
}

/** The builds of abi/admin-1.2.ts, abi/multisig-1.3.ts and abi/token-voting-1.5.ts. */
export const SUPPORTED_BUILDS: readonly SupportedBuild[] = [
	{ slug: "admin", kind: "admin", release: 1, build: 2, tokenHelper: null },
	{ slug: "multisig", kind: "multisig", release: 1, build: 3, tokenHelper: null },
	// TokenVotingSetup 1.5 returns [votingPowerCondition, token].
	{ slug: "token-voting", kind: "tokenVoting", release: 1, build: 5, tokenHelper: 1 },
];

/** OSx PermissionManager's ALLOW_FLAG: a grant without a condition. address(0) is treated the same way. */
export const ALLOW_FLAG: Hex = "0x0000000000000000000000000000000000000002";
const ZERO_ADDRESS: Hex = "0x0000000000000000000000000000000000000000";

/** The events discovery reads; a run recomputing from `events` can select only these. */
export const DISCOVERY_EVENTS = [
	"InstallationPrepared",
	"InstallationApplied",
	"UpdateApplied",
	"UninstallationApplied",
	"Granted",
	"Upgraded",
	"Executed",
] as const;

const lower = (value: string): Hex => value.toLowerCase() as Hex;

/** One plugin build in the address book. */
export interface BookBuild {
	slug: string;
	release: number;
	build: number;
}

const SLUG_BY_REPO: ReadonlyMap<Hex, string> = new Map(
	Object.entries(addressBook.plugins).map(([slug, plugin]) => [lower(plugin.repo), slug]),
);

const BUILDS_BY_IMPLEMENTATION: ReadonlyMap<Hex, readonly BookBuild[]> = (() => {
	const map = new Map<Hex, BookBuild[]>();
	for (const [slug, plugin] of Object.entries(addressBook.plugins)) {
		for (const version of plugin.versions as readonly { release: number; build: number; implementation?: string; placeholder?: boolean }[]) {
			if (!version.implementation || version.placeholder) continue;
			const key = lower(version.implementation);
			map.set(key, [...(map.get(key) ?? []), { slug, release: version.release, build: version.build }]);
		}
	}
	return map;
})();

/** The address-book slug of a plugin repo, or null for a repo the book does not list. */
export function slugOfRepo(repo: string): string | null {
	return SLUG_BY_REPO.get(lower(repo)) ?? null;
}

/** The address-book builds whose plugin implementation is `implementation`. */
export function buildsOfImplementation(implementation: string): readonly BookBuild[] {
	return BUILDS_BY_IMPLEMENTATION.get(lower(implementation)) ?? [];
}

/** The supported build for a slug and version, if the vendored ABIs cover it. */
export function supportedBuild(slug: string | null, release: number, build: number): SupportedBuild | undefined {
	return SUPPORTED_BUILDS.find((b) => b.slug === slug && b.release === release && b.build === build);
}

export type PluginStatus = "prepared" | "installed" | "uninstalled";

export interface DiscoveredPlugin {
	address: Hex;
	/** The plugin setup repo from InstallationPrepared. */
	repo: Hex;
	/** Address-book slug of the repo (admin, multisig, token-voting, …); null when the book does not list it. */
	slug: string | null;
	/** The kind of the slug when the vendored ABIs cover it; null otherwise. */
	kind: PluginKind | null;
	/** The current version: from InstallationPrepared, then UpdateApplied or Upgraded. Null when an update's target is unknown. */
	release: number | null;
	build: number | null;
	/** Lowercase helper addresses from InstallationPrepared. */
	helpers: Hex[];
	preparedBlock: number;
	installedBlock: number | null;
	uninstalledBlock: number | null;
	/** The first block from which the plugin is unsupported; null while it is supported. */
	unsupportedBlock: number | null;
	status: PluginStatus;
}

export type WatchRole = "dao" | "plugin" | "helper" | "condition";

export interface WatchEntry {
	address: Hex;
	/** The block it joined at: the DAO creation block, the prepare block, or the Granted block. */
	from: number;
	role: WatchRole;
	/** The plugin a plugin or helper entry belongs to; null for the DAO and conditions. */
	plugin: Hex | null;
}

export interface Discovery {
	/** By lowercase address, in the order they joined. */
	watch: Map<Hex, WatchEntry>;
	/** By lowercase address, in prepare order. */
	plugins: Map<Hex, DiscoveredPlugin>;
}

/** The state before any event: the DAO, watched from its creation block. */
export function createDiscovery(): Discovery {
	return {
		watch: new Map([[DAO_ADDRESS, { address: DAO_ADDRESS, from: DAO_CREATION_BLOCK, role: "dao", plugin: null }]]),
		plugins: new Map(),
	};
}

export function cloneDiscovery(discovery: Discovery): Discovery {
	return {
		watch: new Map([...discovery.watch].map(([key, entry]) => [key, { ...entry }])),
		plugins: new Map([...discovery.plugins].map(([key, plugin]) => [key, { ...plugin, helpers: [...plugin.helpers] }])),
	};
}

/** The watch list's addresses, for fetchChunk's `watch`. */
export function watchAddresses(discovery: Discovery): Hex[] {
	return [...discovery.watch.keys()];
}

export function isSupported(plugin: DiscoveredPlugin): boolean {
	return plugin.unsupportedBlock === null;
}

/**
 * The discovered contracts as action targets (for actionTargets in
 * actions.ts): each supported plugin by kind, its token helper as "token",
 * and every condition as "condition". Unsupported plugins are left out, so
 * their actions decode raw.
 */
export function discoveredTargets(discovery: Discovery): [Hex, TargetKind][] {
	const targets: [Hex, TargetKind][] = [];
	for (const plugin of discovery.plugins.values()) {
		if (!isSupported(plugin) || plugin.kind === null) continue;
		targets.push([plugin.address, plugin.kind]);
		const build = supportedBuild(plugin.slug, plugin.release ?? -1, plugin.build ?? -1);
		const token = build?.tokenHelper == null ? undefined : plugin.helpers[build.tokenHelper];
		if (token) targets.push([token, "token"]);
	}
	for (const entry of discovery.watch.values()) {
		if (entry.role === "condition") targets.push([entry.address, "condition"]);
	}
	return targets;
}

type Args = Record<string, unknown>;
const argsOf = (event: DecodedEvent): Args => JSON.parse(event.args) as Args;

function addWatch(discovery: Discovery, entry: WatchEntry, added: Hex[]): void {
	if (discovery.watch.has(entry.address)) return;
	discovery.watch.set(entry.address, entry);
	added.push(entry.address);
}

function markUnsupported(plugin: DiscoveredPlugin, block: number): void {
	if (plugin.unsupportedBlock === null) plugin.unsupportedBlock = block;
}

const KIND_BY_SLUG: ReadonlyMap<string, PluginKind> = new Map(SUPPORTED_BUILDS.map((b) => [b.slug, b.kind]));

/**
 * The version an UpdateApplied moved `plugin` to, read from the DAO's
 * `Executed` in the same transaction: its `applyUpdate` action for that
 * plugin carries the plugin setup repo and version tag. Null when there is
 * none (applyUpdate was not called through the DAO's execute).
 */
function updateTarget(executed: readonly DecodedEvent[], plugin: Hex): { repo: Hex; release: number; build: number } | null {
	for (const event of executed) {
		const actions = (argsOf(event).actions ?? []) as { to: string; value: string; data: string }[];
		for (const action of decodeActions(actions, FIXED_TARGETS)) {
			if (action.contract !== "pluginSetupProcessor" || action.function !== "applyUpdate" || !action.args) continue;
			const params = action.args._params as { plugin: string; pluginSetupRef: { versionTag: { release: string; build: string }; pluginSetupRepo: string } };
			if (lower(params.plugin) !== plugin) continue;
			const { versionTag, pluginSetupRepo } = params.pluginSetupRef;
			return { repo: lower(pluginSetupRepo), release: Number(versionTag.release), build: Number(versionTag.build) };
		}
	}
	return null;
}

/**
 * Applies events (any order; they are sorted by block and log index) to
 * `discovery`, in place. Returns the addresses that joined the watch list.
 * Events other than DISCOVERY_EVENTS are ignored.
 */
export function applyDiscovery(discovery: Discovery, events: readonly DecodedEvent[]): Hex[] {
	const sorted = [...events].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
	const executedByTx = new Map<Hex, DecodedEvent[]>();
	for (const event of sorted) {
		if (event.name === "Executed" && event.address === DAO_ADDRESS) {
			executedByTx.set(event.tx, [...(executedByTx.get(event.tx) ?? []), event]);
		}
	}

	const added: Hex[] = [];
	for (const event of sorted) {
		const fromProcessor = event.address === PLUGIN_SETUP_PROCESSOR_ADDRESS;
		switch (event.name) {
			case "InstallationPrepared": {
				if (!fromProcessor) break;
				const args = argsOf(event);
				if (lower(String(args.dao)) !== DAO_ADDRESS) break;
				const address = lower(String(args.plugin));
				const helpers = ((args.preparedSetupData as { helpers: string[] }).helpers ?? []).map(lower);
				let plugin = discovery.plugins.get(address);
				if (!plugin) {
					const repo = lower(String(args.pluginSetupRepo));
					const tag = args.versionTag as { release: string; build: string };
					const slug = slugOfRepo(repo);
					const release = Number(tag.release);
					const build = Number(tag.build);
					plugin = {
						address,
						repo,
						slug,
						kind: slug === null ? null : (KIND_BY_SLUG.get(slug) ?? null),
						release,
						build,
						helpers: [],
						preparedBlock: event.block,
						installedBlock: null,
						uninstalledBlock: null,
						unsupportedBlock: supportedBuild(slug, release, build) ? null : event.block,
						status: "prepared",
					};
					discovery.plugins.set(address, plugin);
				}
				for (const helper of helpers) if (!plugin.helpers.includes(helper)) plugin.helpers.push(helper);
				addWatch(discovery, { address, from: event.block, role: "plugin", plugin: address }, added);
				for (const helper of helpers) addWatch(discovery, { address: helper, from: event.block, role: "helper", plugin: address }, added);
				break;
			}
			case "InstallationApplied": {
				if (!fromProcessor) break;
				const plugin = discovery.plugins.get(lower(String(argsOf(event).plugin)));
				if (!plugin) break;
				plugin.installedBlock = event.block;
				plugin.uninstalledBlock = null;
				plugin.status = "installed";
				break;
			}
			case "UninstallationApplied": {
				if (!fromProcessor) break;
				const plugin = discovery.plugins.get(lower(String(argsOf(event).plugin)));
				if (!plugin) break;
				plugin.uninstalledBlock = event.block;
				plugin.status = "uninstalled";
				break;
			}
			case "UpdateApplied": {
				if (!fromProcessor) break;
				const plugin = discovery.plugins.get(lower(String(argsOf(event).plugin)));
				if (!plugin) break;
				const target = updateTarget(executedByTx.get(event.tx) ?? [], plugin.address);
				if (target && target.repo === plugin.repo) {
					plugin.release = target.release;
					plugin.build = target.build;
					if (!supportedBuild(plugin.slug, target.release, target.build)) markUnsupported(plugin, event.block);
				} else {
					// The new build cannot be told from the tracked events.
					plugin.release = null;
					plugin.build = null;
					markUnsupported(plugin, event.block);
				}
				break;
			}
			case "Upgraded": {
				const plugin = discovery.plugins.get(event.address);
				if (!plugin) break;
				const builds = buildsOfImplementation(String(argsOf(event).implementation)).filter((b) => b.slug === plugin.slug);
				const supported = builds.find((b) => supportedBuild(b.slug, b.release, b.build));
				const known = supported ?? builds.at(-1);
				plugin.release = known?.release ?? null;
				plugin.build = known?.build ?? null;
				if (!supported) markUnsupported(plugin, event.block);
				break;
			}
			case "Granted": {
				if (event.address !== DAO_ADDRESS) break;
				const condition = lower(String(argsOf(event).condition));
				if (condition === ALLOW_FLAG || condition === ZERO_ADDRESS) break;
				addWatch(discovery, { address: condition, from: event.block, role: "condition", plugin: null }, added);
				break;
			}
		}
	}
	return added;
}

/** The discovery state after `events`, starting from createDiscovery(). */
export function discover(events: readonly DecodedEvent[]): Discovery {
	const discovery = createDiscovery();
	applyDiscovery(discovery, events);
	return discovery;
}

/** An `events` row: a decoded log with its block's time. */
export type TimedEvent = DecodedEvent & { time: number };

/** Decodes tracked logs into `events` rows, skipping untracked topics. */
export function decodeTimed(logs: readonly TimedLog[]): TimedEvent[] {
	const events: TimedEvent[] = [];
	for (const log of logs) {
		const event = decodeLog(log);
		if (event) events.push({ ...event, time: log.time });
	}
	return events;
}

function mergeLogs(a: readonly TimedLog[], b: readonly TimedLog[]): TimedLog[] {
	const byPosition = new Map<string, TimedLog>();
	for (const log of [...a, ...b]) byPosition.set(`${log.blockNumber}:${log.logIndex}`, log);
	return [...byPosition.values()].sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
}

export interface DiscoveredChunk {
	/** The state after the chunk; `before` is not changed. */
	discovery: Discovery;
	/**
	 * The chunk's logs plus the re-fetched logs of addresses that joined in
	 * it, sorted. A condition's back-filled logs can be from blocks before the
	 * chunk; they are written with the chunk like the rest.
	 */
	logs: TimedLog[];
	/** The decoded `events` rows of `logs`, ready to write with the new cursor. */
	events: TimedEvent[];
	/** Watch entries that joined in this chunk, in join order. */
	added: WatchEntry[];
}

/**
 * Applies a fetched chunk to the discovery state (§4 Sync step 3). The chunk
 * must have been fetched with `watch: watchAddresses(before)`. When the chunk
 * adds addresses, their logs are fetched again (refetchChunk, two providers)
 * and merged before anything is returned, repeating until no more join. A
 * plugin's or helper's logs are fetched over the chunk and kept from its
 * prepare block. A condition's are fetched from the DAO's creation block to
 * the end of the chunk, so the setup it logged before its `Granted`, in this
 * chunk or an earlier one, is included.
 */
export async function discoverChunk(client: RpcClient, before: Discovery, chunk: LogChunk, head: number): Promise<DiscoveredChunk> {
	const fetched = new Set<Hex>(before.watch.keys());
	let logs: TimedLog[] = chunk.logs;
	for (;;) {
		const discovery = cloneDiscovery(before);
		const events = decodeTimed(logs);
		applyDiscovery(discovery, events);
		const pending = [...discovery.watch.values()].filter((entry) => !fetched.has(entry.address));
		if (pending.length === 0) {
			const added = [...discovery.watch.values()].filter((entry) => !before.watch.has(entry.address));
			return { discovery, logs, events, added };
		}
		const conditions = pending.filter((entry) => entry.role === "condition").map((entry) => entry.address);
		const others = pending.filter((entry) => entry.role !== "condition");
		const extra = await refetchChunk(client, {
			fromBlock: chunk.fromBlock,
			toBlock: chunk.toBlock,
			head,
			addresses: others.map((entry) => entry.address),
			size: chunk.size,
		});
		const backfill = await refetchChunk(client, {
			fromBlock: Math.min(DAO_CREATION_BLOCK, chunk.fromBlock),
			toBlock: chunk.toBlock,
			head,
			addresses: conditions,
			size: chunk.size,
		});
		const joined = new Map(others.map((entry) => [entry.address, entry]));
		for (const entry of pending) fetched.add(entry.address);
		logs = mergeLogs(
			logs,
			[...extra.filter((log) => {
				const entry = joined.get(log.address);
				return entry === undefined || log.blockNumber >= entry.from;
			}), ...backfill],
		);
	}
}
