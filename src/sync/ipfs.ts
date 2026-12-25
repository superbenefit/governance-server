// IPFS metadata (docs/PLAN.md §4 Sync step 3, §4 Providers, §8 "IPFS down").
//
// Each new CID is fetched once, as a raw block (`?format=raw`), from the
// gateways in IPFS_GATEWAYS order. The block's SHA-256 must equal the CID's
// multihash, so a gateway is untrusted: a wrong block is dropped and the next
// gateway is asked. The dag-pb/UnixFS block is then decoded, and the file's
// bytes are stored unchanged in `metadata`. A file that spans more than one
// block, or that cannot be decoded, is recorded as undecodable (`json` NULL)
// and not fetched again; a CID no gateway served stays "metadata pending" and
// is asked for again on the next run. Nothing here throws for a gateway or
// content problem: the run carries on with the other CIDs.
//
// Choice the plan leaves open: a CID this fetcher cannot verify (a codec or
// hash function other than dag-pb/raw with SHA-256) is recorded as
// undecodable too, since no later run could decode it either.

import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { metadataCid } from "./apply";
import { BoundedFetchError, type FetchFn, boundedFetch, errorMessage } from "./fetch";
import type { DecodedEvent } from "./events";

/** Milliseconds per gateway request, body included. */
export const IPFS_TIMEOUT_MS = 10_000;
/**
 * Largest block accepted. The text is stored in one row, and D1 refuses a row over 2,000,000 bytes
 * (https://developers.cloudflare.com/d1/platform/limits/), so this leaves room for the other columns.
 */
export const IPFS_MAX_BYTES = 1_900_000;

/** Multicodec codes of the CIDs this fetcher verifies. */
export const DAG_PB_CODE = dagPb.code; // 0x70
export const RAW_CODE = 0x55;
export const SHA2_256_CODE = sha256.code; // 0x12

/** The events whose `metadata` bytes name an IPFS CID. */
export const METADATA_EVENTS = ["MetadataSet", "ProposalCreated"] as const;

/** Parses IPFS_GATEWAYS: comma-separated https origins, in order of preference. */
export function parseGateways(value: string): string[] {
	const gateways = value
		.split(",")
		.map((entry) => entry.trim().replace(/\/+$/, ""))
		.filter((entry) => entry !== "");
	for (const gateway of gateways) {
		if (new URL(gateway).protocol !== "https:") throw new Error(`IPFS_GATEWAYS: ${gateway} is not https`);
	}
	if (gateways.length === 0) throw new Error("IPFS_GATEWAYS is empty");
	return gateways;
}

/** The raw-block URL of `cid` on `gateway`. */
export function blockUrl(gateway: string, cid: string): string {
	return `${gateway}/ipfs/${cid}?format=raw`;
}

/**
 * Why a CID has no stored content. `unavailable` stays pending; every other
 * reason is final and the CID is recorded as undecodable:
 * - `unsupported_cid`: not a CID, or a codec or hash function other than
 *   dag-pb/raw with SHA-256 (never fetched);
 * - `multi_block`: the file spans more than one block;
 * - `not_a_file`: the block is a UnixFS directory or other non-file node;
 * - `undecodable`: the block, or its content as UTF-8, does not decode;
 * - `unavailable`: no gateway returned a block matching the CID.
 */
export type PendingReason = "unsupported_cid" | "multi_block" | "not_a_file" | "undecodable" | "unavailable";

/** A verified block decoded to its file content, or the reason it cannot be. */
export type BlockContent = { status: "file"; bytes: Uint8Array } | { status: "pending"; reason: Exclude<PendingReason, "unavailable" | "unsupported_cid"> };

/** Parses `cid` and returns it if this fetcher can verify it, otherwise null. */
export function supportedCid(cid: string): CID | null {
	let parsed: CID;
	try {
		parsed = CID.parse(cid);
	} catch {
		return null;
	}
	if (parsed.multihash.code !== SHA2_256_CODE) return null;
	if (parsed.code !== DAG_PB_CODE && parsed.code !== RAW_CODE) return null;
	return parsed;
}

/** True when the SHA-256 of `block` is the digest in `cid`'s multihash. */
export async function blockMatches(cid: CID, block: Uint8Array): Promise<boolean> {
	if (cid.multihash.code !== SHA2_256_CODE) return false;
	const digest = (await sha256.digest(block)).digest;
	const expected = cid.multihash.digest;
	return digest.length === expected.length && digest.every((byte, i) => byte === expected[i]);
}

/**
 * Decodes a verified block to the file it holds. A raw-codec block is the
 * file itself. A dag-pb block must be a UnixFS file (or raw node) with no
 * links; one with links or declared block sizes is a multi-block file.
 */
export function decodeBlock(cid: CID, block: Uint8Array): BlockContent {
	if (cid.code === RAW_CODE) return { status: "file", bytes: block };
	let node: dagPb.PBNode;
	let file: UnixFS;
	try {
		node = dagPb.decode(block);
		if (node.Data === undefined) return { status: "pending", reason: "undecodable" };
		file = UnixFS.unmarshal(node.Data);
	} catch {
		return { status: "pending", reason: "undecodable" };
	}
	if (file.type !== "file" && file.type !== "raw") return { status: "pending", reason: "not_a_file" };
	if (node.Links.length > 0 || file.blockSizes.length > 0) return { status: "pending", reason: "multi_block" };
	return { status: "file", bytes: file.data ?? new Uint8Array(0) };
}

/** The distinct metadata CIDs named by MetadataSet and ProposalCreated events, in event order. */
export function metadataCids(events: Iterable<Pick<DecodedEvent, "name" | "args">>): string[] {
	const cids = new Set<string>();
	for (const event of events) {
		if (!(METADATA_EVENTS as readonly string[]).includes(event.name)) continue;
		const args = JSON.parse(event.args) as { metadata?: unknown };
		if (typeof args.metadata !== "string") continue;
		const cid = metadataCid(args.metadata);
		if (cid !== null) cids.add(cid);
	}
	return [...cids];
}

export interface FetchMetadataOptions {
	/** Gateway origins in order of preference (parseGateways(env.IPFS_GATEWAYS)). */
	gateways: readonly string[];
	/** Injected in tests; defaults to the global fetch. */
	fetch?: FetchFn;
	/** Unix seconds for `fetched_at`; defaults to the clock. */
	now?: () => number;
	timeoutMs?: number;
	maxBytes?: number;
}

/** One gateway attempt that did not give a usable block. */
export interface GatewayFailure {
	gateway: string;
	error: string;
}

export interface PendingCid {
	cid: string;
	reason: PendingReason;
	failures: GatewayFailure[];
}

export interface MetadataReport {
	/** CIDs verified and stored by this run, in request order. */
	stored: string[];
	/** CIDs recorded as undecodable (NULL json) by this run, in request order. */
	undecodable: PendingCid[];
	/** CIDs still pending after this run: no gateway served them. */
	pending: PendingCid[];
	/** CIDs already in `metadata`, not fetched. */
	known: string[];
	/** True when at least one CID was stored: a rebuild trigger (§4 Sync step 4). */
	newMetadata: boolean;
}

type CidOutcome = { status: "stored"; text: string } | { status: "pending"; reason: PendingReason; failures: GatewayFailure[] };

/** Fetches one CID from the gateways in order and returns its verified UTF-8 content, or why it is pending. */
export async function fetchCid(cid: string, options: FetchMetadataOptions): Promise<CidOutcome> {
	const parsed = supportedCid(cid);
	if (parsed === null) return { status: "pending", reason: "unsupported_cid", failures: [] };
	const failures: GatewayFailure[] = [];
	for (const gateway of options.gateways) {
		let block: Uint8Array;
		try {
			({ body: block } = await boundedFetch(
				blockUrl(gateway, cid),
				{ headers: { accept: "application/vnd.ipld.raw" } },
				{ timeoutMs: options.timeoutMs ?? IPFS_TIMEOUT_MS, maxBytes: options.maxBytes ?? IPFS_MAX_BYTES, fetch: options.fetch },
			));
		} catch (error) {
			failures.push({ gateway, error: error instanceof BoundedFetchError ? `${error.kind}: ${error.message}` : errorMessage(error) });
			continue;
		}
		if (!(await blockMatches(parsed, block))) {
			failures.push({ gateway, error: "block does not match the CID's SHA-256" });
			continue;
		}
		// The block is verified, so every gateway would return the same bytes:
		// a content problem is final for this run.
		const content = decodeBlock(parsed, block);
		if (content.status === "pending") return { status: "pending", reason: content.reason, failures };
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content.bytes);
		} catch {
			return { status: "pending", reason: "undecodable", failures };
		}
		return { status: "stored", text };
	}
	return { status: "pending", reason: "unavailable", failures };
}

/**
 * Fetches every CID in `cids` that is not yet in `metadata`, stores the
 * verified ones as fetched (marking the derived tables stale, a durable
 * rebuild trigger) and records the undecodable ones with NULL json (no
 * content, so nothing to rebuild).
 * CIDs already in `metadata` (either way) are not requested again.
 */
export async function fetchMetadata(db: D1Database, cids: Iterable<string>, options: FetchMetadataOptions): Promise<MetadataReport> {
	const { results } = await db.prepare("SELECT cid FROM metadata").all<{ cid: string }>();
	const stored = new Set(results.map((row) => row.cid));
	const now = options.now ?? (() => Math.floor(Date.now() / 1000));
	const report: MetadataReport = { stored: [], undecodable: [], pending: [], known: [], newMetadata: false };

	for (const cid of new Set(cids)) {
		if (stored.has(cid)) {
			report.known.push(cid);
			continue;
		}
		const outcome = await fetchCid(cid, options);
		if (outcome.status === "pending") {
			const entry = { cid, reason: outcome.reason, failures: outcome.failures };
			if (outcome.reason === "unavailable") {
				report.pending.push(entry);
				continue;
			}
			// Final: every gateway would serve the same verified block.
			await db.prepare("INSERT OR IGNORE INTO metadata (cid, json, fetched_at) VALUES (?, NULL, ?)").bind(cid, now()).run();
			stored.add(cid);
			report.undecodable.push(entry);
			continue;
		}
		// Stored with `rebuild_version = 0` in one batch, as a chunk's events
		// are, so a run that dies before its rebuild still rebuilds next run
		// and the archive step never freezes the row the metadata missed.
		await db.batch([
			db.prepare("INSERT OR IGNORE INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, outcome.text, now()),
			db.prepare("UPDATE sync_state SET rebuild_version = 0"),
		]);
		stored.add(cid);
		report.stored.push(cid);
	}
	report.newMetadata = report.stored.length > 0;
	return report;
}
