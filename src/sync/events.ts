// Event decoding (docs/PLAN.md §4 "Events decoded", §5 `events`). A raw log
// from eth_getLogs becomes one `events` row: its position, the event name,
// the decoded arguments as JSON, and the raw topics and data.
//
// Every tracked event is looked up by topic0 in one table built from the
// vendored ABIs. Events that share a name across contracts (MetadataSet,
// Upgraded, ProposalCreated, …) have identical signatures there, so one
// entry serves every source; the table refuses to build otherwise.
//
// `args` encoding: an object keyed by parameter name; every integer
// (uint8 … uint256, int*) is a decimal string, so uint256 values survive
// JSON unchanged; addresses, bytes and bytesN are lowercase 0x hex; bool
// and string are as decoded; tuples are objects keyed by component name;
// arrays are arrays.

import { type AbiEvent, type AbiParameter, type Hex, decodeEventLog, toEventSelector } from "viem";
import { z } from "zod";
import {
	adminAbi,
	daoAbi,
	executeSelectorConditionAbi,
	governanceErc20Abi,
	multisigAbi,
	pluginSetupProcessorAbi,
	tokenVotingAbi,
} from "../../abi";
import { blockNumber, hash32 } from "./rpc";

/** The rows of the §4 "Events decoded" table. */
export type EventSource = "dao" | "pluginSetupProcessor" | "plugin" | "multisig" | "tokenVoting" | "token" | "condition";

/** The events tracked per source, as the plan's table lists them. */
export const SOURCE_EVENTS = {
	dao: ["Granted", "Revoked", "MetadataSet", "Executed", "NewURI"],
	pluginSetupProcessor: ["InstallationPrepared", "InstallationApplied", "UpdateApplied", "UninstallationApplied"],
	plugin: ["ProposalCreated", "ProposalExecuted", "MetadataSet", "TargetSet", "Upgraded"],
	multisig: ["Approved", "MembersAdded", "MembersRemoved", "MultisigSettingsUpdated"],
	tokenVoting: ["VoteCast", "VotingSettingsUpdated", "VotingMinApprovalUpdated"],
	token: ["Transfer", "DelegateChanged", "DelegateVotesChanged"],
	condition: ["SelectorAllowed", "SelectorDisallowed", "NativeTransfersAllowed", "NativeTransfersDisallowed"],
} as const satisfies Record<EventSource, readonly string[]>;

/** The ABIs each source's events are taken from. */
const SOURCE_ABIS: Record<EventSource, readonly (readonly unknown[])[]> = {
	dao: [daoAbi],
	pluginSetupProcessor: [pluginSetupProcessorAbi],
	plugin: [adminAbi, multisigAbi, tokenVotingAbi],
	multisig: [multisigAbi],
	tokenVoting: [tokenVotingAbi],
	token: [governanceErc20Abi],
	condition: [executeSelectorConditionAbi],
};

function isEvent(item: unknown): item is AbiEvent {
	return typeof item === "object" && item !== null && (item as { type?: unknown }).type === "event";
}

/** Names, types and indexed flags of an event's parameters, for comparison. */
function shape(event: AbiEvent): string {
	const param = (p: AbiParameter & { indexed?: boolean }): unknown => [
		p.name ?? "",
		p.type,
		p.indexed ?? false,
		"components" in p ? (p.components as readonly AbiParameter[]).map(param) : [],
	];
	return JSON.stringify([event.name, event.inputs.map(param)]);
}

function buildTables() {
	const byTopic = new Map<Hex, AbiEvent>();
	const sourceTopics = {} as Record<EventSource, readonly Hex[]>;
	for (const source of Object.keys(SOURCE_EVENTS) as EventSource[]) {
		const topics: Hex[] = [];
		for (const name of SOURCE_EVENTS[source]) {
			const found = SOURCE_ABIS[source].flat().filter((item): item is AbiEvent => isEvent(item) && item.name === name);
			if (found.length === 0) throw new Error(`no ABI has event ${name} for source ${source}`);
			for (const event of found) {
				const topic = toEventSelector(event);
				const known = byTopic.get(topic);
				// Same topic0 but different names or indexed flags would decode differently.
				if (known && shape(known) !== shape(event)) {
					throw new Error(`topic0 ${topic} (${name}) has two definitions`);
				}
				byTopic.set(topic, known ?? event);
				if (!topics.includes(topic)) topics.push(topic);
			}
		}
		sourceTopics[source] = topics;
	}
	return { byTopic, sourceTopics };
}

const tables = buildTables();

/** Every tracked event by topic0. */
export const EVENTS_BY_TOPIC: ReadonlyMap<Hex, AbiEvent> = tables.byTopic;

/** The topic0 list per source, for the log filters. */
export const SOURCE_TOPICS: Readonly<Record<EventSource, readonly Hex[]>> = tables.sourceTopics;

/** The union of the sources' topic0 lists, without duplicates, for one filter. */
export function topicsFor(sources: readonly EventSource[]): Hex[] {
	return [...new Set(sources.flatMap((source) => SOURCE_TOPICS[source]))];
}

const lowerHex = z
	.string()
	.regex(/^0x([0-9a-fA-F]{2})*$/, "hex data")
	.transform((value) => value.toLowerCase() as Hex);
const address = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/, "address")
	.transform((value) => value.toLowerCase() as Hex);

/** One log as eth_getLogs returns it, in the D1 encodings. */
export const rpcLog = z.object({
	address,
	topics: z.array(hash32).max(4),
	data: lowerHex,
	blockNumber,
	blockHash: hash32,
	transactionHash: hash32,
	logIndex: blockNumber,
	removed: z.boolean().optional(),
});
export type RpcLog = z.output<typeof rpcLog>;

/** An `events` row without `time`, which comes from the block (§4 Sync step 2). */
export interface DecodedEvent {
	block: number;
	log_index: number;
	tx: Hex;
	address: Hex;
	name: string;
	/** JSON object; see the encoding at the top of this file. */
	args: string;
	/** JSON array of the raw topics. */
	topics: string;
	data: Hex;
}

export class LogDecodeError extends Error {
	override readonly name = "LogDecodeError";
}

/**
 * Decodes a log into an `events` row. Returns null when topic0 is not a
 * tracked event (or the log has no topics). Throws LogDecodeError when topic0
 * is tracked but the topics or data do not match its ABI.
 */
export function decodeLog(log: RpcLog): DecodedEvent | null {
	const [topic0] = log.topics;
	const event = topic0 === undefined ? undefined : EVENTS_BY_TOPIC.get(topic0);
	if (!event) return null;
	let decoded: { args?: unknown };
	try {
		decoded = decodeEventLog({ abi: [event], topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true });
	} catch (error) {
		throw new LogDecodeError(
			`cannot decode ${event.name} at block ${log.blockNumber} log ${log.logIndex}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const values = (decoded.args ?? {}) as Record<string, unknown>;
	const args: Record<string, unknown> = {};
	for (const input of event.inputs) {
		if (!input.name) throw new LogDecodeError(`${event.name} has an unnamed parameter`);
		args[input.name] = encodeValue(input, values[input.name]);
	}
	return {
		block: log.blockNumber,
		log_index: log.logIndex,
		tx: log.transactionHash,
		address: log.address,
		name: event.name,
		args: JSON.stringify(args),
		topics: JSON.stringify(log.topics),
		data: log.data,
	};
}

/**
 * Converts one decoded value to its JSON encoding, directed by its ABI type
 * (the `args` encoding above). Also used for decoded action arguments.
 */
export function encodeValue(param: AbiParameter, value: unknown): unknown {
	const array = /^(.*)\[\d*\]$/.exec(param.type);
	if (array) {
		const element = { ...param, type: array[1] as string };
		return (value as readonly unknown[]).map((item) => encodeValue(element, item));
	}
	if (param.type === "tuple") {
		const components = (param as { components: readonly AbiParameter[] }).components;
		const out: Record<string, unknown> = {};
		components.forEach((component, index) => {
			const key = component.name || String(index);
			const item = Array.isArray(value) ? value[index] : (value as Record<string, unknown>)[key];
			out[key] = encodeValue(component, item);
		});
		return out;
	}
	if (/^u?int\d*$/.test(param.type)) return (value as bigint | number).toString();
	if (param.type === "address" || param.type.startsWith("bytes")) return (value as string).toLowerCase();
	return value;
}
