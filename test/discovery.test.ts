import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics, encodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { addressBook, source as bookSource } from "../abi/addresses/mainnet";
import { daoAbi, multisigAbi, pluginSetupProcessorAbi } from "../abi";
import { actionTargets } from "../src/sync/actions";
import { DAO_ADDRESS, DAO_CREATION_BLOCK, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "../src/sync/dao";
import {
	ALLOW_FLAG,
	DISCOVERY_EVENTS,
	SUPPORTED_BUILDS,
	applyDiscovery,
	buildsOfImplementation,
	cloneDiscovery,
	createDiscovery,
	decodeTimed,
	discover,
	discoverChunk,
	discoveredTargets,
	isSupported,
	type TimedEvent,
	slugOfRepo,
	watchAddresses,
} from "../src/sync/discovery";
import { type DecodedEvent, decodeLog, rpcLog } from "../src/sync/events";
import { type TimedLog, fetchChunk } from "../src/sync/logs";
import { parseRpcUrls } from "../src/sync/providers";
import { derivePermissions } from "../src/sync/permissions";
import { RpcClient } from "../src/sync/rpc";
import history from "./fixtures/aragon/history.json";

// Real sb.dao.eth logs, blocks 26,329,757 to 26,580,818, as two providers returned them.
type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean };
const HISTORY: RawLog[] = history.logs;
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;

const providers = parseRpcUrls(env.RPC_URLS);
/** The finalized block when the fixture was taken; older than PublicNode's window for the whole range. */
const HEAD = 26_584_748;
const LAST = history.toBlock;

const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const CELL = "0xebfe24114b17c662181447ae7176063c09148bf7";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const SPRB = "0x55f4a38deb10823ebcd01433df4ed037733c2268";
const EXECUTE_CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const GCP_PREPARED = 26_330_057;
const SBP_PREPARED = 26_530_790;
const SBP_GRANTED = 26_530_794;

type Filter = { fromBlock: string; toBlock: string; address: string[]; topics: (string[] | string | null)[] };
type Call = { host: string; method: string; params: unknown[] };

function matches(log: RawLog, filter: Filter): boolean {
	const block = Number(log.blockNumber);
	if (block < Number(filter.fromBlock) || block > Number(filter.toBlock)) return false;
	if (!filter.address.map((a) => a.toLowerCase()).includes(log.address.toLowerCase())) return false;
	return filter.topics.every((wanted, i) => {
		if (wanted === null) return true;
		const topic = log.topics[i]?.toLowerCase();
		return (Array.isArray(wanted) ? wanted : [wanted]).some((w) => w.toLowerCase() === topic);
	});
}

/** Every provider serves eth_getLogs from `pool` and block headers from BLOCKS (or a made-up header). */
function mockChain(pool: RawLog[] = HISTORY) {
	const calls: Call[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		const host = new URL(url).hostname;
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
		calls.push({ host, method, params });
		if (method === "eth_getLogs") {
			return Response.json({ jsonrpc: "2.0", id, result: pool.filter((log) => matches(log, params[0] as Filter)) });
		}
		if (method === "eth_getBlockByNumber") {
			const number = params[0] as string;
			const log = pool.find((l) => Number(l.blockNumber) === Number(number));
			const known = BLOCKS[String(Number(number))];
			const result = log && { number, hash: log.blockHash, timestamp: `0x${(known?.timestamp ?? 1_800_000_000).toString(16)}` };
			return Response.json({ jsonrpc: "2.0", id, result: result ?? null });
		}
		throw new Error(`unexpected ${method}`);
	};
	return { client: new RpcClient(providers, { fetch }), calls };
}

const getLogs = (calls: Call[]) => calls.filter((c) => c.method === "eth_getLogs").map((c) => c.params[0] as Filter);

const timed = (log: RawLog): TimedLog => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 0 });
const decoded = (logs: RawLog[]): DecodedEvent[] => decodeTimed(logs.map(timed));
const before = (block: number) => HISTORY.filter((log) => Number(log.blockNumber) < block);
const named = (name: string, address?: string) =>
	HISTORY.filter((log) => {
		const event = decodeLog(rpcLog.parse(log));
		return event?.name === name && (address === undefined || event.address === address);
	});

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (address: string): Hex => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;

/** A synthetic log of `eventName` from `abi`, encoded with viem. */
function synthetic(abi: readonly unknown[], eventName: string, args: Record<string, unknown>, at: { address: string; block: number; logIndex: number; tx?: Hex }): RawLog {
	const event = (abi as AbiEvent[]).find((item) => item.type === "event" && item.name === eventName) as AbiEvent;
	const topics = encodeEventTopics({ abi: [event], eventName, args } as never) as Hex[];
	const body = event.inputs.filter((input) => !input.indexed);
	const data = encodeAbiParameters(body, body.map((input) => args[input.name as string]));
	return {
		address: at.address,
		topics,
		data,
		blockNumber: hex(at.block),
		blockHash: pad(hex(at.block)),
		transactionHash: at.tx ?? pad(hex(at.block * 1000 + at.logIndex)),
		logIndex: hex(at.logIndex),
	};
}

/** The real SBP InstallationPrepared, with its plugin, repo and version replaced. */
function prepared(plugin: string, repo: string, release: number, build: number, block: number): RawLog {
	const [real] = named("InstallationPrepared").filter((log) => Number(log.blockNumber) === SBP_PREPARED);
	const args = JSON.parse((decodeLog(rpcLog.parse(real as RawLog)) as DecodedEvent).args) as Record<string, unknown>;
	return synthetic(
		pluginSetupProcessorAbi,
		"InstallationPrepared",
		{ ...args, plugin, pluginSetupRepo: repo, versionTag: { release, build }, preparedSetupData: { helpers: [], permissions: [] } },
		{ address: PLUGIN_SETUP_PROCESSOR_ADDRESS, block, logIndex: 1 },
	);
}

describe("address book", () => {
	it("is vendored from artifacts-hub 8973f71 for mainnet", () => {
		expect(bookSource.commit.startsWith("8973f71")).toBe(true);
		expect(bookSource.path).toBe("addresses/1.json");
		expect(addressBook.chainId).toBe(1);
		expect(addressBook.pluginSetupProcessor.toLowerCase()).toBe(PLUGIN_SETUP_PROCESSOR_ADDRESS);
	});

	it("lists every supported build with an implementation", () => {
		for (const supported of SUPPORTED_BUILDS) {
			const plugin = addressBook.plugins[supported.slug as keyof typeof addressBook.plugins];
			const version = plugin.versions.find((v) => v.release === supported.release && v.build === supported.build);
			expect(version && "implementation" in version).toBe(true);
		}
	});

	it("names the repos of the DAO's plugins", () => {
		expect(slugOfRepo("0xA4371a239D08bfBA6E8894eccf8466C6323A52C3")).toBe("admin");
		expect(slugOfRepo("0x8c278e37d0817210e18a7958524b7d0a1faa6f7b")).toBe("multisig");
		expect(slugOfRepo("0xb7401cD221ceAFC54093168B814Cc3d42579287f")).toBe("token-voting");
		expect(slugOfRepo("0x000000000000000000000000000000000000dead")).toBeNull();
		expect(buildsOfImplementation("0x517BD0E1fbE9dDf828fD139b19CF9F434Da94371")).toEqual([{ slug: "multisig", release: 1, build: 3 }]);
	});
});

describe("watch list", () => {
	it("starts with the DAO at its creation block", () => {
		const discovery = createDiscovery();
		expect(watchAddresses(discovery)).toEqual([DAO_ADDRESS]);
		expect(discovery.watch.get(DAO_ADDRESS)).toMatchObject({ from: DAO_CREATION_BLOCK, role: "dao" });
		expect(discovery.plugins.size).toBe(0);
	});

	it("re-fetches a chunk for a plugin prepared in it, so its MembersAdded at the prepare block is included", async () => {
		// One synthetic GC log a block before its InstallationPrepared: not watched yet, so dropped.
		const early = synthetic(multisigAbi, "MembersAdded", { members: [DAO_ADDRESS] }, { address: GCP, block: GCP_PREPARED - 1, logIndex: 0 });
		const { client, calls } = mockChain([...HISTORY, early]);
		const state = discover(decoded(before(GCP_PREPARED)));
		expect(state.watch.has(GCP)).toBe(false);

		const chunk = await fetchChunk(client, { fromBlock: GCP_PREPARED - 100, toBlock: GCP_PREPARED + 100, head: HEAD, watch: watchAddresses(state) });
		const isMembersAdded = (log: TimedLog) => decodeLog(log)?.name === "MembersAdded" && log.address === GCP;
		expect(chunk.logs.some(isMembersAdded)).toBe(false);
		const fetchesBefore = getLogs(calls).length;

		const result = await discoverChunk(client, state, chunk, HEAD);

		// The same range was fetched again, for the new addresses only, from two providers.
		const refetches = getLogs(calls).slice(fetchesBefore);
		expect(refetches.length).toBe(2);
		for (const filter of refetches) {
			expect([Number(filter.fromBlock), Number(filter.toBlock)]).toEqual([chunk.fromBlock, chunk.toBlock]);
			expect(filter.address).toEqual([GCP, "0xa4d6877759daee284ef541a04cedb915e027ff6d"]);
		}
		const membersAdded = result.logs.filter(isMembersAdded);
		expect(membersAdded.map((log) => log.blockNumber)).toEqual([GCP_PREPARED]);
		expect(result.events.some((e) => e.name === "MembersAdded" && e.block === GCP_PREPARED && e.time === BLOCKS[String(GCP_PREPARED)]?.timestamp)).toBe(true);
		expect(result.added.map((e) => [e.address, e.role, e.from])).toEqual([
			[GCP, "plugin", GCP_PREPARED],
			["0xa4d6877759daee284ef541a04cedb915e027ff6d", "helper", GCP_PREPARED],
		]);
		expect(result.discovery.plugins.get(GCP)).toMatchObject({ slug: "multisig", kind: "multisig", release: 1, build: 3, status: "installed" });
		// The input state is not changed.
		expect(state.watch.has(GCP)).toBe(false);
	});

	it("adds the condition contract a Granted event names", () => {
		const state = discover(decoded(before(SBP_GRANTED)));
		expect(state.watch.has(EXECUTE_CONDITION)).toBe(false);
		const granted = named("Granted", DAO_ADDRESS).filter((log) => Number(log.blockNumber) === SBP_GRANTED);
		const added = applyDiscovery(state, decoded(granted));
		expect(added).toContain(EXECUTE_CONDITION);
		expect(state.watch.get(EXECUTE_CONDITION)).toMatchObject({ role: "condition", from: SBP_GRANTED, plugin: null });
	});

	it("does not add ALLOW_FLAG or a Granted from another contract", () => {
		const grant = (condition: string, address: string) =>
			synthetic(daoAbi, "Granted", { permissionId: pad("0x01"), here: DAO_ADDRESS, where: DAO_ADDRESS, who: ADMIN, condition }, { address, block: LAST, logIndex: 0 });
		const state = createDiscovery();
		expect(applyDiscovery(state, decoded([grant(ALLOW_FLAG, DAO_ADDRESS), grant(EXECUTE_CONDITION, ADMIN)]))).toEqual([]);
	});

	it("keeps a condition's logs from earlier in the chunk its Granted is in", async () => {
		const { client } = mockChain();
		const state = discover(decoded(before(SBP_PREPARED)));
		const chunk = await fetchChunk(client, { fromBlock: SBP_PREPARED, toBlock: SBP_GRANTED, head: HEAD, watch: watchAddresses(state) });
		const result = await discoverChunk(client, state, chunk, HEAD);
		const selectorAllowed = result.events.filter((e) => e.name === "SelectorAllowed" && e.address === EXECUTE_CONDITION);
		expect(selectorAllowed.map((e) => e.block)).toEqual([SBP_PREPARED]);
	});

	it("back-fills a condition's setup logged in an earlier chunk than its Granted, so condition_state lists setMetadata", async () => {
		const { client, calls } = mockChain();
		const state0 = discover(decoded(before(SBP_PREPARED)));
		const stored: TimedEvent[] = [];
		// Chunk 1 holds the prepare (and the condition's SelectorAllowed); chunk 2 the Granted.
		const chunk1 = await fetchChunk(client, { fromBlock: SBP_PREPARED, toBlock: SBP_PREPARED + 1, head: HEAD, watch: watchAddresses(state0) });
		const first = await discoverChunk(client, state0, chunk1, HEAD);
		expect(first.discovery.watch.has(EXECUTE_CONDITION)).toBe(false);
		expect(first.events.some((e) => e.address === EXECUTE_CONDITION)).toBe(false);
		stored.push(...first.events);

		const chunk2 = await fetchChunk(client, { fromBlock: SBP_PREPARED + 2, toBlock: SBP_GRANTED, head: HEAD, watch: watchAddresses(first.discovery) });
		const fetchesBefore = getLogs(calls).length;
		const second = await discoverChunk(client, first.discovery, chunk2, HEAD);
		expect(second.added.map((e) => [e.address, e.role])).toContainEqual([EXECUTE_CONDITION, "condition"]);
		// The back-fill asked for the condition only, from the DAO's creation block.
		const backfill = getLogs(calls).slice(fetchesBefore).filter((f) => f.address.includes(EXECUTE_CONDITION));
		expect(backfill.length).toBeGreaterThanOrEqual(2);
		for (const filter of backfill) expect(filter.address).toEqual([EXECUTE_CONDITION]);
		expect(Math.min(...backfill.map((f) => Number(f.fromBlock)))).toBe(DAO_CREATION_BLOCK);
		expect(Math.max(...backfill.map((f) => Number(f.toBlock)))).toBe(SBP_GRANTED);
		const selectorAllowed = second.events.filter((e) => e.name === "SelectorAllowed" && e.address === EXECUTE_CONDITION);
		expect(selectorAllowed.map((e) => e.block)).toEqual([SBP_PREPARED]);
		stored.push(...second.events);

		// End to end: the permission SBP executes under carries the condition's state.
		const rows = derivePermissions(stored, actionTargets(discoveredTargets(second.discovery)));
		const guarded = rows.filter((row) => row.condition_addr === EXECUTE_CONDITION);
		expect(guarded.length).toBe(1);
		const conditionState = JSON.parse(guarded[0]!.condition_state as string) as { selectors: { selector: string }[] };
		expect(conditionState.selectors.map((s) => s.selector)).toEqual([toFunctionSelector("setMetadata(bytes)")]);
	});
});

describe("plugin identification", () => {
	it("identifies the four plugins of §3 as installed and supported", () => {
		const state = discover(decoded(HISTORY));
		const summary = [...state.plugins.values()].map((p) => [p.address, p.slug, `${p.release}.${p.build}`, p.status, isSupported(p)]);
		expect(summary).toEqual([
			[ADMIN, "admin", "1.2", "installed", true],
			[GCP, "multisig", "1.3", "installed", true],
			[CELL, "multisig", "1.3", "installed", true],
			[SBP, "token-voting", "1.5", "installed", true],
		]);
		expect(state.plugins.get(SBP)?.helpers).toEqual(["0x9a89fdc585cba59c27a6c33191daf3288c6670ad", SPRB]);
	});

	it("marks a plugin with an unknown repo, or a build without an ABI, unsupported", () => {
		const unknownRepo = "0x1111111111111111111111111111111111111111";
		const oldMultisig = "0x2222222222222222222222222222222222222222";
		const state = discover(
			decoded([
				prepared(unknownRepo, "0x000000000000000000000000000000000000dead", 1, 1, LAST - 1),
				prepared(oldMultisig, "0x8c278e37d0817210e18a7958524b7d0a1faa6f7b", 1, 2, LAST),
			]),
		);
		expect(state.plugins.get(unknownRepo)).toMatchObject({ slug: null, kind: null, unsupportedBlock: LAST - 1, status: "prepared" });
		expect(state.plugins.get(oldMultisig)).toMatchObject({ slug: "multisig", kind: "multisig", build: 2, unsupportedBlock: LAST });
		// Still watched from the prepare block, and never an action target.
		expect(state.watch.get(unknownRepo)).toMatchObject({ role: "plugin", from: LAST - 1 });
		expect(discoveredTargets(state).map(([address]) => address)).not.toContain(unknownRepo);
	});

	it("labels a plugin uninstalled after UninstallationApplied and keeps its history", () => {
		const events = decoded(HISTORY);
		const uninstall = synthetic(
			pluginSetupProcessorAbi,
			"UninstallationApplied",
			{ dao: DAO_ADDRESS, plugin: GCP, preparedSetupId: pad("0x33") },
			{ address: PLUGIN_SETUP_PROCESSOR_ADDRESS, block: LAST + 1, logIndex: 0 },
		);
		const state = discover([...events, ...decoded([uninstall])]);
		expect(state.plugins.get(GCP)).toMatchObject({ status: "uninstalled", installedBlock: 26_330_065, uninstalledBlock: LAST + 1, preparedBlock: GCP_PREPARED });
		// Still watched, so its earlier events (and any later ones) stay part of the record.
		expect(state.watch.get(GCP)).toMatchObject({ role: "plugin", from: GCP_PREPARED });
		expect(events.filter((e) => e.address === GCP).length).toBeGreaterThan(0);
		expect(discover(events).plugins.get(GCP)?.status).toBe("installed");
	});

	it("marks a plugin unsupported from an Upgraded to an unknown implementation, not before", () => {
		const at = LAST + 10;
		const upgraded = synthetic(multisigAbi, "Upgraded", { implementation: "0x3333333333333333333333333333333333333333" }, { address: GCP, block: at, logIndex: 0 });
		const events = [...decoded(HISTORY), ...decoded([upgraded])];
		const beforeUpgrade = discover(events.filter((e) => e.block < at));
		expect(isSupported(beforeUpgrade.plugins.get(GCP)!)).toBe(true);
		const after = discover(events);
		expect(after.plugins.get(GCP)).toMatchObject({ unsupportedBlock: at, release: null, build: null });
		expect(isSupported(after.plugins.get(CELL)!)).toBe(true);
		// The real Upgraded each plugin proxy logs at creation names its supported implementation.
		expect([GCP, CELL, SBP].map((plugin) => named("Upgraded", plugin).length)).toEqual([1, 1, 1]);
	});

	it("keeps a plugin supported after an UpdateApplied to a supported build, and not after one it cannot identify", () => {
		const at = LAST + 20;
		const tx = pad("0xabc");
		const applyUpdate = encodeFunctionData({
			abi: pluginSetupProcessorAbi,
			functionName: "applyUpdate",
			args: [
				DAO_ADDRESS,
				{
					plugin: GCP,
					pluginSetupRef: { versionTag: { release: 1, build: 3 }, pluginSetupRepo: "0x8c278e37d0817210e18a7958524b7d0a1faa6f7b" },
					initData: "0x",
					permissions: [],
					helpersHash: pad("0x00"),
				},
			],
		});
		const update = (block: number, txHash: Hex) =>
			synthetic(pluginSetupProcessorAbi, "UpdateApplied", { dao: DAO_ADDRESS, plugin: GCP, preparedSetupId: pad("0x1"), appliedSetupId: pad("0x2") }, { address: PLUGIN_SETUP_PROCESSOR_ADDRESS, block, logIndex: 0, tx: txHash });
		const executed = synthetic(
			daoAbi,
			"Executed",
			{ actor: ADMIN, callId: pad("0x0"), actions: [{ to: PLUGIN_SETUP_PROCESSOR_ADDRESS, value: 0n, data: applyUpdate }], allowFailureMap: 0n, failureMap: 0n, execResults: ["0x"] },
			{ address: DAO_ADDRESS, block: at, logIndex: 1, tx },
		);
		const known = discover([...decoded(HISTORY), ...decoded([update(at, tx), executed])]);
		expect(known.plugins.get(GCP)).toMatchObject({ release: 1, build: 3, unsupportedBlock: null });

		const unknown = discover([...decoded(HISTORY), ...decoded([update(at, pad("0xdef"))])]);
		expect(unknown.plugins.get(GCP)).toMatchObject({ release: null, build: null, unsupportedBlock: at });
	});
});

describe("discovery over the DAO's history", () => {
	it("ends with the DAO, the four plugins, their helpers including SPRB, and the execute condition watched: 257 logs in 11 blocks", async () => {
		const { client } = mockChain();
		let state = createDiscovery();
		const logs: TimedLog[] = [];
		let size: number | undefined;
		for (let from = DAO_CREATION_BLOCK; from <= LAST; ) {
			const chunk = await fetchChunk(client, { fromBlock: from, toBlock: LAST, head: HEAD, watch: watchAddresses(state), size });
			const result = await discoverChunk(client, state, chunk, HEAD);
			state = result.discovery;
			logs.push(...result.logs);
			size = chunk.size;
			from = chunk.toBlock + 1;
		}

		expect(logs.length).toBe(257);
		expect(new Set(logs.map((log) => log.blockNumber)).size).toBe(11);
		const watched = watchAddresses(state);
		for (const address of [DAO_ADDRESS, ADMIN, GCP, CELL, SBP, SPRB, EXECUTE_CONDITION]) expect(watched).toContain(address);
		expect(watched.length).toBe(10);
		expect(state.watch.get(EXECUTE_CONDITION)?.role).toBe("condition");

		// Recomputing from the stored events gives the same state.
		const recomputed = discover(decodeTimed(logs).filter((e) => (DISCOVERY_EVENTS as readonly string[]).includes(e.name)));
		expect(recomputed).toEqual(state);
		expect(cloneDiscovery(state)).toEqual(state);

		const targets = actionTargets(discoveredTargets(state));
		expect(targets.get(SBP)).toBe("tokenVoting");
		expect(targets.get(GCP)).toBe("multisig");
		expect(targets.get(ADMIN)).toBe("admin");
		expect(targets.get(SPRB)).toBe("token");
		expect(targets.get(EXECUTE_CONDITION)).toBe("condition");
	});
});
