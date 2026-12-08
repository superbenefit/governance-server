import { env } from "cloudflare:workers";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { sha256 } from "multiformats/hashes/sha2";
import { stringToHex } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { metadataCid } from "../src/sync/apply";
import {
	RAW_CODE,
	blockMatches,
	decodeBlock,
	fetchCid,
	fetchMetadata,
	metadataCids,
	parseGateways,
	supportedCid,
} from "../src/sync/ipfs";
import fixture from "./fixtures/ipfs/blocks.json";

const FILEBASE = "https://ipfs.filebase.io";
const PINATA = "https://gateway.pinata.cloud";
const GATEWAYS = parseGateways(env.IPFS_GATEWAYS);
const NOW = 1_765_000_000;

const BLOCKS: Record<string, string> = fixture.blocks;
const bytesOf = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** The real proposal whose description holds HTML. */
const HTML_CID = "QmfT22eQJHTukxjrsK4cKmwhXiMsy1ijXKcbG1oLBpd8g3";
const HTML_JSON =
	'{"title":"Switch rather\'s GC signer addresses","summary":"Swap signer.agoraea.eth for rathermercurial.eth","description":"<p>Proposal to remove rathermercurial\'s secondary signer (signer.agoraea.eth) from the General Circle multisig, to be replaced with their primary signer (rathermercurial.eth)</p>","resources":[]}';
const DAO_CID = "QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr";

/** A two-block UnixFS file: a root with links and declared block sizes. */
async function multiBlockFile(): Promise<{ cid: string; block: Uint8Array }> {
	const leaf = async (text: string) => {
		const bytes = new TextEncoder().encode(text);
		return { cid: CID.createV1(RAW_CODE, await sha256.digest(bytes)), size: bytes.length };
	};
	const parts = [await leaf('{"title":"long'), await leaf(' proposal"}')];
	const file = new UnixFS({ type: "file", blockSizes: parts.map((p) => BigInt(p.size)) });
	const block = dagPb.encode(
		dagPb.prepare({ Data: file.marshal(), Links: parts.map((p) => ({ Hash: p.cid, Name: "", Tsize: p.size })) }),
	);
	return { cid: CID.createV0(await sha256.digest(block)).toString(), block };
}

interface Call {
	url: string;
	accept: string | null;
}

/** A fetch that serves `route(url)` and records every request. */
function mockFetch(route: (url: string) => Response | Promise<Response> | Error) {
	const calls: Call[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		calls.push({ url, accept: new Headers(init?.headers).get("accept") });
		const result = await route(url);
		if (result instanceof Error) throw result;
		return result;
	};
	return { fetch, calls };
}

/** Every fixture block served by every gateway. */
const serveFixtures = (url: string) => {
	const cid = new URL(url).pathname.split("/").pop() ?? "";
	const b64 = BLOCKS[cid];
	return b64 === undefined ? new Response("not found", { status: 404 }) : new Response(bytesOf(b64));
};

async function storedRow(cid: string) {
	return env.DB.prepare("SELECT cid, json, fetched_at FROM metadata WHERE cid = ?").bind(cid).first<{ cid: string; json: string; fetched_at: number }>();
}

beforeEach(async () => {
	await env.DB.prepare("DELETE FROM metadata").run();
});

describe("gateways", () => {
	it("parses IPFS_GATEWAYS in order: filebase, then pinata", () => {
		expect(GATEWAYS).toEqual([FILEBASE, PINATA]);
	});

	it("refuses non-https and empty lists", () => {
		expect(() => parseGateways("http://example.test")).toThrow(/https/);
		expect(() => parseGateways(" , ")).toThrow(/empty/);
	});
});

describe("block verification and decoding", () => {
	it("every real fixture block matches its CID and decodes to a single-block file", async () => {
		for (const [cid, b64] of Object.entries(BLOCKS)) {
			const parsed = supportedCid(cid);
			expect(parsed).not.toBeNull();
			expect(await blockMatches(parsed!, bytesOf(b64))).toBe(true);
			const content = decodeBlock(parsed!, bytesOf(b64));
			expect(content.status).toBe("file");
			expect(() => JSON.parse(new TextDecoder().decode(content.status === "file" ? content.bytes : undefined))).not.toThrow();
		}
	});

	it("a changed byte no longer matches", async () => {
		const block = bytesOf(BLOCKS[HTML_CID]!);
		block[block.length - 3] = block.at(-3)! ^ 1;
		expect(await blockMatches(supportedCid(HTML_CID)!, block)).toBe(false);
	});

	it("a block with links is a multi-block file", async () => {
		const { cid, block } = await multiBlockFile();
		expect(decodeBlock(supportedCid(cid)!, block)).toEqual({ status: "pending", reason: "multi_block" });
	});

	it("a raw-codec CIDv1 is the file itself", async () => {
		const bytes = new TextEncoder().encode('{"a":1}');
		const cid = CID.createV1(RAW_CODE, await sha256.digest(bytes));
		expect(decodeBlock(cid, bytes)).toEqual({ status: "file", bytes });
	});

	it("a UnixFS directory is not a file", async () => {
		const block = dagPb.encode(dagPb.prepare({ Data: new UnixFS({ type: "directory" }).marshal() }));
		const cid = CID.createV0(await sha256.digest(block));
		expect(decodeBlock(cid, block)).toEqual({ status: "pending", reason: "not_a_file" });
	});

	it("only dag-pb or raw CIDs hashed with SHA-256 are supported", async () => {
		const digest = await sha256.digest(new Uint8Array([1]));
		expect(supportedCid("not-a-cid")).toBeNull();
		expect(supportedCid(CID.createV1(0x71, digest).toString())).toBeNull(); // dag-cbor
		expect(supportedCid(CID.createV1(RAW_CODE, Digest.create(0xb220, digest.digest)).toString())).toBeNull(); // blake2b-256
		expect(supportedCid(CID.createV1(RAW_CODE, digest).toString())?.code).toBe(RAW_CODE);
		expect(supportedCid(CID.createV1(0x70, digest).toString())?.version).toBe(1);
		expect(supportedCid(HTML_CID)?.version).toBe(0);
	});
});

describe("fetchCid", () => {
	it("asks ipfs.filebase.io first, for the raw block", async () => {
		const { fetch, calls } = mockFetch(serveFixtures);
		const outcome = await fetchCid(HTML_CID, { gateways: GATEWAYS, fetch });
		expect(outcome).toEqual({ status: "stored", text: HTML_JSON });
		expect(calls).toEqual([{ url: `${FILEBASE}/ipfs/${HTML_CID}?format=raw`, accept: "application/vnd.ipld.raw" }]);
	});

	it("asks gateway.pinata.cloud for the same CID when filebase fails", async () => {
		for (const failure of [new Response("bad gateway", { status: 502 }), new TypeError("connection reset")]) {
			const { fetch, calls } = mockFetch((url) => (url.startsWith(FILEBASE) ? failure : serveFixtures(url)));
			const outcome = await fetchCid(HTML_CID, { gateways: GATEWAYS, fetch });
			expect(outcome).toEqual({ status: "stored", text: HTML_JSON });
			expect(calls.map((c) => c.url)).toEqual([`${FILEBASE}/ipfs/${HTML_CID}?format=raw`, `${PINATA}/ipfs/${HTML_CID}?format=raw`]);
		}
	});

	it("drops a block that does not match the CID and tries the next gateway", async () => {
		const forged = new TextEncoder().encode(HTML_JSON.replace("<p>", "<p><script>alert(1)</script>"));
		const { fetch, calls } = mockFetch((url) => (url.startsWith(FILEBASE) ? new Response(forged) : serveFixtures(url)));
		const outcome = await fetchCid(HTML_CID, { gateways: GATEWAYS, fetch });
		expect(outcome).toEqual({ status: "stored", text: HTML_JSON });
		expect(calls).toHaveLength(2);
	});

	it("is unavailable when no gateway serves a matching block", async () => {
		const { fetch } = mockFetch((url) => (url.startsWith(FILEBASE) ? new Response("wrong") : new Response("", { status: 504 })));
		const outcome = await fetchCid(HTML_CID, { gateways: GATEWAYS, fetch });
		expect(outcome).toMatchObject({ status: "pending", reason: "unavailable" });
		expect(outcome.status === "pending" && outcome.failures.map((f) => f.gateway)).toEqual([FILEBASE, PINATA]);
	});

	it("gives up on a gateway that does not answer in time", async () => {
		const { fetch } = mockFetch((url) =>
			url.startsWith(FILEBASE) ? new Promise<Response>(() => {}) : serveFixtures(url),
		);
		const outcome = await fetchCid(HTML_CID, { gateways: GATEWAYS, fetch, timeoutMs: 20 });
		expect(outcome).toEqual({ status: "stored", text: HTML_JSON });
	});

	it("never requests an unsupported CID", async () => {
		const { fetch, calls } = mockFetch(serveFixtures);
		expect(await fetchCid("not-a-cid", { gateways: GATEWAYS, fetch })).toEqual({ status: "pending", reason: "unsupported_cid", failures: [] });
		expect(calls).toEqual([]);
	});
});

describe("fetchMetadata", () => {
	it("stores a single-block file byte for byte, HTML untouched, and reports new metadata", async () => {
		const { fetch } = mockFetch(serveFixtures);
		const report = await fetchMetadata(env.DB, [HTML_CID, DAO_CID], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report).toEqual({ stored: [HTML_CID, DAO_CID], undecodable: [], pending: [], known: [], newMetadata: true });

		const row = await storedRow(HTML_CID);
		expect(row).toEqual({ cid: HTML_CID, json: HTML_JSON, fetched_at: NOW });
		expect(row!.json).toContain('"description":"<p>Proposal to remove');
		// Byte for byte: the stored text re-encodes to exactly the block's file data.
		const content = decodeBlock(supportedCid(HTML_CID)!, bytesOf(BLOCKS[HTML_CID]!));
		expect(new TextEncoder().encode(row!.json)).toEqual(content.status === "file" ? content.bytes : null);
	});

	it("does not fetch a CID that is already stored, and reports no new metadata", async () => {
		await env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(HTML_CID, HTML_JSON, 1).run();
		const { fetch, calls } = mockFetch(serveFixtures);
		const report = await fetchMetadata(env.DB, [HTML_CID, HTML_CID], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report).toEqual({ stored: [], undecodable: [], pending: [], known: [HTML_CID], newMetadata: false });
		expect(calls).toEqual([]);
		expect((await storedRow(HTML_CID))!.fetched_at).toBe(1);
	});

	it("records a multi-block file as undecodable (NULL json) and does not request it again next run", async () => {
		const { cid, block } = await multiBlockFile();
		const { fetch, calls } = mockFetch((url) => (url.includes(cid) ? new Response(block) : serveFixtures(url)));
		const report = await fetchMetadata(env.DB, [cid], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report).toMatchObject({ stored: [], undecodable: [{ cid, reason: "multi_block" }], pending: [], newMetadata: false });
		expect(await storedRow(cid)).toEqual({ cid, json: null, fetched_at: NOW });

		const next = await fetchMetadata(env.DB, [cid], { gateways: GATEWAYS, fetch, now: () => NOW + 1 });
		expect(next).toMatchObject({ stored: [], undecodable: [], pending: [], known: [cid] });
		expect(calls.filter((c) => c.url.includes(cid))).toHaveLength(1);
	});

	it("records a CID it cannot verify as undecodable without requesting it", async () => {
		// CIDv1 raw with an identity multihash: not SHA-256, so never verifiable.
		const cid = "bafkqaaa";
		const { fetch, calls } = mockFetch(serveFixtures);
		const report = await fetchMetadata(env.DB, [cid], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report).toMatchObject({ stored: [], undecodable: [{ cid, reason: "unsupported_cid" }], pending: [] });
		expect(calls).toEqual([]);
		expect(await storedRow(cid)).toEqual({ cid, json: null, fetched_at: NOW });
	});

	it("with every gateway down, keeps the item pending and carries on with the rest", async () => {
		const { fetch, calls } = mockFetch((url) => (url.includes(HTML_CID) ? new TypeError("network down") : serveFixtures(url)));
		const report = await fetchMetadata(env.DB, [HTML_CID, DAO_CID], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report.stored).toEqual([DAO_CID]);
		expect(report.pending).toMatchObject([{ cid: HTML_CID, reason: "unavailable" }]);
		expect(report.newMetadata).toBe(true);
		expect(await storedRow(HTML_CID)).toBeNull();
		expect(calls.filter((c) => c.url.includes(HTML_CID)).map((c) => new URL(c.url).origin)).toEqual([FILEBASE, PINATA]);

		// Next run: gateways are back; the pending item is fetched and stored.
		const next = await fetchMetadata(env.DB, [HTML_CID, DAO_CID], { gateways: GATEWAYS, fetch: mockFetch(serveFixtures).fetch, now: () => NOW });
		expect(next).toEqual({ stored: [HTML_CID], undecodable: [], pending: [], known: [DAO_CID], newMetadata: true });
	});

	it("reports no new metadata when nothing was stored", async () => {
		const { fetch } = mockFetch(() => new Response("", { status: 503 }));
		const report = await fetchMetadata(env.DB, [HTML_CID], { gateways: GATEWAYS, fetch, now: () => NOW });
		expect(report.newMetadata).toBe(false);
		expect((await fetchMetadata(env.DB, [], { gateways: GATEWAYS, fetch })).newMetadata).toBe(false);
	});
});

describe("metadataCids", () => {
	const event = (name: string, uri: string) => ({ name, args: JSON.stringify({ metadata: stringToHex(uri) }) });

	it("collects distinct bare CIDs from MetadataSet and ProposalCreated, as metadataCid gives them", () => {
		const events = [
			event("MetadataSet", `ipfs://${DAO_CID}`),
			event("ProposalCreated", `ipfs://${HTML_CID}`),
			event("MetadataSet", DAO_CID),
			event("NewURI", `ipfs://${HTML_CID}`),
			event("MetadataSet", ""),
		];
		expect(metadataCids(events)).toEqual([DAO_CID, HTML_CID]);
		expect(metadataCid(stringToHex(`ipfs://${HTML_CID}`))).toBe(HTML_CID);
	});
});
