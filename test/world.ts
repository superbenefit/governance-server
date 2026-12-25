// A stand-in for everything the server reads: an Ethereum JSON-RPC provider, an
// IPFS gateway, GitHub's source archives, the documents cells host themselves and
// the sites' deploy hooks. It answers from what the test writes. The logs are
// encoded with the vendored Aragon ABIs, so the code under test decodes them as it
// would real ones. All data here is made up, except the DAO's and Aragon's
// addresses and the governance repository's name.

import { UnixFS } from "ipfs-unixfs";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { createTar } from "nanotar";
import { type Abi, type AbiEvent, type Hex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, getAddress, keccak256, numberToHex, parseAbi, stringToHex } from "viem";
import { namehash } from "viem/ens";
import { daoAbi, executeSelectorConditionAbi, governanceErc20Abi, multisigAbi, pluginSetupProcessorAbi, tokenVotingAbi } from "../abi";
import { addressBook } from "../abi/addresses/mainnet";
import { DAO_ADDRESS, DAO_CREATION_BLOCK, EXECUTE_PROPOSAL_PERMISSION_ID, PLUGIN_SETUP_PROCESSOR_ADDRESS } from "../src/sync/dao";
import { ALLOW_FLAG } from "../src/sync/discovery";
import type { FetchFn } from "../src/sync/fetch";

/** A made-up address: 0xa1a1…. */
export const address = (byte: string): Hex => `0x${byte.repeat(20)}`;

const ZERO = address("00");
const BYTES32 = `0x${"00".repeat(32)}` as Hex;
export const START = DAO_CREATION_BLOCK;
/** A block's timestamp, 12 seconds apart. */
export const timeOf = (block: number) => 1_760_000_000 + (block - START) * 12;
const hashOf = (block: number) => keccak256(numberToHex(block));

const ABIS = [daoAbi, pluginSetupProcessorAbi, multisigAbi, tokenVotingAbi, governanceErc20Abi, executeSelectorConditionAbi] as unknown as Abi[];

const safeAbi = parseAbi(["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"]);
/** ENS's Universal Resolver, and the text record it is asked for. */
const ensAbi = parseAbi([
	"function reverseWithGateways(bytes reverseName, uint256 coinType, string[] gateways) view returns (string, address, address)",
	"function resolveWithGateways(bytes name, bytes data, string[] gateways) view returns (bytes, address)",
]);
const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);

type RpcAnswer = { result: unknown } | { error: { code: number; message: string; data?: Hex } };

interface Log {
	address: Hex;
	topics: Hex[];
	data: Hex;
	blockNumber: Hex;
	blockHash: Hex;
	transactionHash: Hex;
	logIndex: Hex;
	removed: boolean;
}

export interface Vote {
	abstain: bigint;
	yes: bigint;
	no: bigint;
	hasSucceeded: boolean;
}

export class World {
	/** The finalized block. */
	head = START + 100;
	readonly logs: Log[] = [];
	readonly blocks = new Map<string, Uint8Array>();
	/** What TokenVoting answers for a proposal id. */
	readonly votes = new Map<bigint, Vote>();
	/** Hosts that answer nothing but errors. */
	readonly down = new Set<string>();
	/** Hosts asked, in order. */
	readonly requests: string[] = [];
	/** GitHub repositories' files at main, by path. */
	readonly repos = new Map<string, Record<string, string>>();
	/** The accounts that are Safes. */
	readonly safes = new Map<Hex, { owners: Hex[]; threshold: number }>();
	/** Primary ENS names by address. */
	readonly names = new Map<Hex, string>();
	/** The daoURI record of an ENS name. */
	readonly daoUris = new Map<string, string>();
	/** What a self-hosted cell answers at its daoURI. */
	readonly pages = new Map<string, unknown>();
	/** Deploy hooks called, by host. */
	readonly builds: string[] = [];
	/** Overrides a host's answer to a JSON-RPC method. */
	rpc: (host: string, method: string, params: unknown[]) => RpcAnswer | undefined = () => undefined;

	/** Adds a log. The event comes from the ABI that names it, `args` by parameter name. */
	emit(block: number, from: Hex, name: string, args: Record<string, unknown>): Hex {
		const event = ABIS.flat().find((item): item is AbiEvent => item.type === "event" && item.name === name);
		if (!event) throw new Error(`no event ${name}`);
		const logIndex = this.logs.filter((log) => log.blockNumber === numberToHex(block)).length;
		const tx = keccak256(stringToHex(`${block}`));
		const inputs = event.inputs.filter((input) => !input.indexed);
		this.logs.push({
			address: from,
			topics: encodeEventTopics({ abi: [event] as Abi, eventName: name, args }) as Hex[],
			data: encodeAbiParameters(inputs, inputs.map((input) => args[input.name as string])),
			blockNumber: numberToHex(block),
			blockHash: hashOf(block),
			transactionHash: tx,
			logIndex: numberToHex(logIndex),
			removed: false,
		});
		return tx;
	}

	/** Publishes JSON on the IPFS stand-in; returns the bytes an event carries for it. */
	async publish(json: unknown): Promise<Hex> {
		const file = new UnixFS({ type: "file", data: new TextEncoder().encode(JSON.stringify(json)) });
		const block = dagPb.encode(dagPb.prepare({ Data: file.marshal(), Links: [] }));
		const cid = CID.createV1(dagPb.code, await sha256.digest(block)).toString();
		this.blocks.set(cid, block);
		return stringToHex(`ipfs://${cid}`);
	}

	/** A plugin prepared at `block`, as PluginSetupProcessor logs it. Anyone can prepare one. */
	prepare(block: number, slug: "admin" | "multisig" | "token-voting", build: number, plugin: Hex, helpers: Hex[] = []): void {
		this.emit(block, PLUGIN_SETUP_PROCESSOR_ADDRESS, "InstallationPrepared", {
			sender: address("99"),
			dao: DAO_ADDRESS,
			preparedSetupId: BYTES32,
			pluginSetupRepo: addressBook.plugins[slug].repo,
			versionTag: { release: 1, build },
			data: "0x",
			plugin,
			preparedSetupData: { helpers, permissions: [] },
		});
	}

	/** The DAO accepts a prepared plugin. */
	install(block: number, plugin: Hex): void {
		this.emit(block, PLUGIN_SETUP_PROCESSOR_ADDRESS, "InstallationApplied", { dao: DAO_ADDRESS, plugin, preparedSetupId: BYTES32, appliedSetupId: BYTES32 });
	}

	grant(block: number, where: Hex, who: Hex, permissionId: Hex, condition: Hex = ALLOW_FLAG): void {
		this.emit(block, DAO_ADDRESS, "Granted", { permissionId, here: DAO_ADDRESS, where, who, condition });
	}

	revoke(block: number, where: Hex, who: Hex, permissionId: Hex): void {
		this.emit(block, DAO_ADDRESS, "Revoked", { permissionId, here: DAO_ADDRESS, where, who });
	}

	propose(block: number, plugin: Hex, proposalId: bigint, options: { creator?: Hex; metadata?: Hex; endBlock?: number; actions?: { to: Hex; value: bigint; data: Hex }[] } = {}): void {
		this.emit(block, plugin, "ProposalCreated", {
			proposalId,
			creator: options.creator ?? address("a1"),
			startDate: BigInt(timeOf(block)),
			endDate: BigInt(timeOf(options.endBlock ?? block + 10)),
			metadata: options.metadata ?? "0x",
			actions: options.actions ?? [],
			allowFailureMap: 0n,
		});
	}

	/** The fetch to hand to the code under test. */
	readonly fetch: FetchFn = async (input, init) => {
		const url = new URL(input);
		this.requests.push(url.host);
		if (this.down.has(url.host)) return new Response("down", { status: 503 });
		if (url.host === "github.com") {
			const [, repo = "", ref = ""] = /^\/([^/]+\/[^/]+)\/archive\/(?:refs\/heads\/)?(.+)\.tar\.gz$/.exec(url.pathname) ?? [];
			const files = this.repos.get(ref === "main" ? repo : `${repo}@${ref}`);
			return files ? new Response(await archive(files, ref === "main" ? commitOf(files) : ref)) : new Response("not found", { status: 404 });
		}
		if (url.host.endsWith("hook.test")) {
			this.builds.push(url.host);
			return Response.json({ success: true });
		}
		const page = this.pages.get(input);
		if (page !== undefined) return Response.json(page);
		if (url.host.startsWith("ipfs")) {
			const block = this.blocks.get(url.pathname.slice("/ipfs/".length));
			return block ? new Response(block) : new Response("not found", { status: 404 });
		}
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
		return Response.json({ jsonrpc: "2.0", id, ...(this.rpc(url.host, method, params) ?? this.answer(method, params)) });
	};

	private answer(method: string, params: unknown[]): RpcAnswer {
		if (method === "eth_getBlockByNumber") {
			const block = params[0] === "finalized" ? this.head : Number(params[0]);
			return { result: { number: numberToHex(block), hash: hashOf(block), timestamp: numberToHex(timeOf(block)) } };
		}
		if (method === "eth_getLogs") {
			const filter = params[0] as { fromBlock: Hex; toBlock: Hex; address: Hex[]; topics: Hex[][] };
			const wanted = this.logs.filter(
				(log) =>
					Number(log.blockNumber) >= Number(filter.fromBlock) &&
					Number(log.blockNumber) <= Number(filter.toBlock) &&
					filter.address.includes(log.address) &&
					filter.topics[0]?.includes(log.topics[0] as Hex),
			);
			return { result: wanted };
		}
		if (method === "eth_call") {
			const { to, data } = params[0] as { to: Hex; data: Hex };
			const known = this.safe(to.toLowerCase() as Hex, data) ?? this.ens(data);
			if (known) return { result: known };
			try {
				const call = decodeFunctionData({ abi: tokenVotingAbi, data });
				const vote = this.votes.get((call.args as readonly bigint[])[0] as bigint);
				if (vote && call.functionName === "hasSucceeded") return { result: encodeFunctionResult({ abi: tokenVotingAbi, functionName: "hasSucceeded", result: vote.hasSucceeded }) };
				if (vote && call.functionName === "getProposal") return { result: encodeProposal(vote) };
			} catch {
				// Not a TokenVoting call: an ENS lookup that finds nothing.
			}
			return { error: { code: 3, message: "execution reverted" } };
		}
		return { error: { code: -32601, message: `no such method ${method}` } };
	}

	/** An account that is not a Safe has no code, so it answers nothing. */
	private safe(account: Hex, data: Hex): Hex | null {
		const functionName = (["getOwners", "getThreshold"] as const).find((name) => encodeFunctionData({ abi: safeAbi, functionName: name }) === data);
		const safe = this.safes.get(account);
		if (functionName === undefined || safe === undefined) return functionName === undefined ? null : "0x";
		return functionName === "getOwners"
			? encodeFunctionResult({ abi: safeAbi, functionName, result: safe.owners.map((owner) => getAddress(owner)) })
			: encodeFunctionResult({ abi: safeAbi, functionName, result: BigInt(safe.threshold) });
	}

	private ens(data: Hex): Hex | null {
		let call: ReturnType<typeof decodeFunctionData<typeof ensAbi>>;
		try {
			call = decodeFunctionData({ abi: ensAbi, data });
		} catch {
			return null;
		}
		if (call.functionName === "reverseWithGateways") {
			const name = this.names.get(call.args[0]);
			return name === undefined ? null : encodeFunctionResult({ abi: ensAbi, functionName: call.functionName, result: [name, ZERO, ZERO] });
		}
		const [node, key] = decodeFunctionData({ abi: textAbi, data: call.args[1] }).args;
		const uri = [...this.daoUris].find(([name]) => key === "daoURI" && namehash(name) === node)?.[1];
		return uri === undefined ? null : encodeFunctionResult({ abi: ensAbi, functionName: call.functionName, result: [encodeFunctionResult({ abi: textAbi, result: uri }), ZERO] });
	}
}

/** A commit id that changes with the files. */
export const commitOf = (files: Record<string, string>) => keccak256(stringToHex(JSON.stringify(files))).slice(2, 42);

/** A repository's .tar.gz as GitHub makes it: one top folder, the commit in a pax global header, and a long path's folders in the ustar prefix field. */
async function archive(files: Record<string, string>, commit: string): Promise<Uint8Array> {
	const text = new TextEncoder();
	const record = `52 comment=${commit}\n`;
	const entries = Object.entries(files).map(([path, data]) => {
		const name = `repository-main/${path}`;
		const cut = name.length > 100 ? name.indexOf("/", name.length - 101) : -1;
		return { name: name.slice(cut + 1), prefix: name.slice(0, Math.max(cut, 0)), data: text.encode(data) };
	});
	const tar = createTar([{ name: "pax_global_header", data: record }, ...entries]);
	const setField = (at: number, value: string) => tar.set(text.encode(value), at);
	setField(156, "g");
	let offset = 1024;
	for (const { prefix, data } of entries) {
		setField(offset + 345, prefix);
		offset += 512 + Math.ceil(data.length / 512) * 512;
	}
	return new Uint8Array(await new Response(new Response(tar).body?.pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

function encodeProposal({ abstain, yes, no }: Vote): Hex {
	const parameters = { votingMode: 0, supportThreshold: 0, startDate: 0n, endDate: 0n, snapshotTimepoint: 0n, minVotingPower: 0n };
	const result = [false, false, parameters, { abstain, yes, no }, [], 0n, { target: ZERO, operation: 0 }];
	return encodeFunctionResult({ abi: tokenVotingAbi as Abi, functionName: "getProposal", result });
}

export const ADMIN = address("ad");
export const COUNCIL = address("c0");
export const VOTING = address("70");
export const TOKEN = address("7e");
export const [alice, bob, carol] = [address("a1"), address("b2"), address("c3")];

/** A DAO with an admin (alice), a 2-of-3 multisig GCP, and token voting SBP where alice and bob hold tokens. */
export async function smallDao(): Promise<World> {
	const world = new World();
	world.emit(START, DAO_ADDRESS, "MetadataSet", { metadata: await world.publish({ name: "Test DAO", description: "A DAO." }) });
	world.prepare(START, "admin", 2, ADMIN);
	world.install(START, ADMIN);
	world.grant(START, ADMIN, alice, EXECUTE_PROPOSAL_PERMISSION_ID);

	world.prepare(START + 1, "multisig", 3, COUNCIL);
	world.emit(START + 1, COUNCIL, "MembersAdded", { members: [alice, bob, carol] });
	world.emit(START + 1, COUNCIL, "MultisigSettingsUpdated", { onlyListed: true, minApprovals: 2 });
	world.emit(START + 1, COUNCIL, "MetadataSet", { metadata: await world.publish({ name: "Council", processKey: "GCP" }) });
	world.install(START + 2, COUNCIL);

	world.prepare(START + 3, "token-voting", 5, VOTING, [address("75"), TOKEN]);
	for (const [to, value] of [
		[alice, 60n],
		[bob, 40n],
	] as const) {
		world.emit(START + 3, TOKEN, "Transfer", { from: ZERO, to, value });
		world.emit(START + 3, TOKEN, "DelegateChanged", { delegator: to, fromDelegate: ZERO, toDelegate: to });
		world.emit(START + 3, TOKEN, "DelegateVotesChanged", { delegate: to, previousBalance: 0n, newBalance: value });
	}
	world.emit(START + 3, VOTING, "MetadataSet", { metadata: await world.publish({ name: "Community", processKey: "SBP" }) });
	world.install(START + 4, VOTING);
	return world;
}

/** Operational Governance, whose signers are the DAO's cells. */
export const CELLS = address("ce");
export const REPO = "superbenefit/governance";
/** The deploy hooks of vitest.config.ts: the governance site's, and the cell alpha's site's. */
export const [SITE_HOOK, ALPHA_HOOK] = ["deploy-hook.test", "alpha-hook.test"];

/** A Markdown file with front matter. */
export const file = (frontmatter: Record<string, unknown>, body = "") => `---\n${JSON.stringify(frontmatter)}\n---\n${body}`;
/** A cell file for `account`. */
export const cellFile = (title: string, account: Hex, extra: Record<string, unknown> = {}) =>
	file({ title, account: `eip155:1:${getAddress(account)}`, members: { source: "safe" }, hosting: "hosted", ...extra });

/** smallDao() with Operational Governance, signed by `signers`, and a governance repository with an index page. */
export async function daoWithCells(signers: Hex[]): Promise<World> {
	const world = await smallDao();
	world.prepare(START + 5, "multisig", 3, CELLS);
	world.emit(START + 5, CELLS, "MembersAdded", { members: signers });
	world.emit(START + 5, CELLS, "MultisigSettingsUpdated", { onlyListed: true, minApprovals: 1 });
	world.emit(START + 5, CELLS, "MetadataSet", { metadata: await world.publish({ name: "Operational Governance", processKey: "CELL" }) });
	world.install(START + 6, CELLS);
	world.repos.set(REPO, { "index.md": file({ title: "Governance" }) });
	return world;
}
