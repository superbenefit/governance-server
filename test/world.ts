// A stand-in for everything sync() reads: an Ethereum JSON-RPC provider and an
// IPFS gateway, answering from logs the test writes. The logs are encoded with
// the vendored Aragon ABIs, so the code under test decodes them as it would
// real ones. All data here is made up, except the DAO's and Aragon's addresses.

import { UnixFS } from "ipfs-unixfs";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { type Abi, type AbiEvent, type Hex, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, numberToHex, stringToHex } from "viem";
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
	/** Overrides a host's answer to a JSON-RPC method. */
	rpc: (host: string, method: string, params: unknown[]) => { result: unknown } | { error: { code: number; message: string } } | undefined = () => undefined;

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
		if (url.host.startsWith("ipfs")) {
			const block = this.blocks.get(url.pathname.slice("/ipfs/".length));
			return block ? new Response(block) : new Response("not found", { status: 404 });
		}
		const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
		return Response.json({ jsonrpc: "2.0", id, ...(this.rpc(url.host, method, params) ?? this.answer(method, params)) });
	};

	private answer(method: string, params: unknown[]): { result: unknown } | { error: { code: number; message: string } } {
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
			const { data } = params[0] as { data: Hex };
			try {
				const call = decodeFunctionData({ abi: tokenVotingAbi, data });
				const vote = this.votes.get((call.args as readonly bigint[])[0] as bigint);
				if (vote && call.functionName === "hasSucceeded") return { result: encodeFunctionResult({ abi: tokenVotingAbi, functionName: "hasSucceeded", result: vote.hasSucceeded }) };
				if (vote && call.functionName === "getProposal") return { result: encodeProposal(vote) };
			} catch {
				// Not a TokenVoting call: an ENS lookup, which finds no name.
			}
			return { error: { code: 3, message: "execution reverted" } };
		}
		return { error: { code: -32601, message: `no such method ${method}` } };
	}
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
