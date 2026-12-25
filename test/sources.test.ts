// What the server accepts from Ethereum providers, IPFS gateways and proposal authors.
import { expect, test } from "vitest";
import { boundedFetch } from "../src/sync/fetch";
import { fetchCid } from "../src/sync/ipfs";
import { fetchChunk } from "../src/sync/logs";
import { RpcClient } from "../src/sync/rpc";
import { sanitizeDescription } from "../src/sync/sanitize";
import { COUNCIL, START, World, smallDao } from "./world";

const ONE = "rpc-one.test";
const TWO = "rpc-two.test";
const client = (world: World) => RpcClient.fromEnv({ RPC_URLS: `https://${ONE},https://${TWO}` }, { fetch: world.fetch });
const chunk = (world: World) => fetchChunk(client(world), { fromBlock: START, toBlock: world.head, head: world.head, watch: [COUNCIL], size: 64 });

test("a provider that answers null is not believed, and the next one is asked", async () => {
	const world = new World();
	world.rpc = (host) => (host === ONE ? { result: null } : undefined);
	expect((await client(world).pin()).number).toBe(world.head);
	expect(world.requests).toEqual([ONE, TWO]);
});

test("a range the provider finds too large is halved, and the chunk says where it ends", async () => {
	const world = await smallDao();
	world.rpc = (_host, method, params) => {
		const { fromBlock, toBlock } = params[0] as { fromBlock: string; toBlock: string };
		return method === "eth_getLogs" && Number(toBlock) - Number(fromBlock) >= 20 ? { error: { code: -32602, message: "range 63 exceeds limit of 20" } } : undefined;
	};
	expect(await chunk(world)).toMatchObject({ size: 16, toBlock: START + 15, provider: ONE });
});

test("a rate limit is not taken for a range that is too large", async () => {
	const world = await smallDao();
	world.rpc = (host, method) => (host === ONE && method === "eth_getLogs" ? { error: { code: -32005, message: "rate limit exceeded" } } : undefined);
	expect(await chunk(world)).toMatchObject({ size: 64, provider: TWO });
});

test("a provider that is behind the finalized block is passed over, not asked for less and less", async () => {
	const world = await smallDao();
	// PublicNode's and Pocket's answer to a range past their newest block, 2026-12-24.
	world.rpc = (host, method) => (host === ONE && method === "eth_getLogs" ? { error: { code: -32602, message: "block range extends beyond current head block" } } : undefined);
	expect(await chunk(world)).toMatchObject({ size: 64, provider: TWO });
});

test("a provider that refuses even one block doesn't stop the others from being asked", async () => {
	const world = await smallDao();
	world.rpc = (host, method) => (host === ONE && method === "eth_getLogs" ? { error: { code: -32602, message: "range not available" } } : undefined);
	expect((await chunk(world)).provider).toBe(TWO);
});

test("no logs from a provider that doesn't have the blocks yet is not taken for no events", async () => {
	const world = await smallDao();
	// MEV Blocker's answer to a range past its newest block, 2026-12-24.
	world.rpc = (host, method) => (host === ONE ? { result: method === "eth_getLogs" ? [] : null } : undefined);
	const { provider, logs } = await chunk(world);
	expect([provider, logs.length > 0]).toEqual([TWO, true]);
});

test("logs from outside the range asked for, or from another chain history, are refused", async () => {
	const world = await smallDao();
	const stray = { ...world.logs[0], blockNumber: "0x1" };
	world.rpc = (host, method) => (host === ONE && method === "eth_getLogs" ? { result: [stray] } : undefined);
	expect((await chunk(world)).provider).toBe(TWO);

	world.rpc = (_host, method) => (method === "eth_getBlockByNumber" ? { result: { number: "0x1", hash: `0x${"00".repeat(32)}`, timestamp: "0x1" } } : undefined);
	await expect(chunk(world)).rejects.toThrow(/differs from the logs/);
});

test("a response over the size limit is cut off", async () => {
	const response = async () => new Response("x".repeat(101));
	await expect(boundedFetch("https://a.test", {}, { timeoutMs: 1000, maxBytes: 100, fetch: response })).rejects.toMatchObject({ kind: "too_large" });
});

test("a gateway that serves other content than the CID names is not believed", async () => {
	const world = new World();
	await world.publish({ title: "Real" });
	const [cid] = [...world.blocks.keys()] as [string];
	const gateways = ["https://lying.test", "https://ipfs-one.test"];
	const fetch: typeof world.fetch = (input, init) => (input.startsWith("https://lying.test") ? Promise.resolve(new Response("fake")) : world.fetch(input, init));
	expect(await fetchCid(cid, { gateways, fetch })).toEqual({ status: "stored", text: '{"title":"Real"}' });
	expect(await fetchCid(cid, { gateways: gateways.slice(0, 1), fetch })).toMatchObject({ status: "pending", reason: "unavailable" });
});

// The local database doesn't enforce D1's limit of 2,000,000 bytes for a row, so this checks what is fetched.
test("metadata too big for a database row is not stored", async () => {
	const world = new World();
	await world.publish({ description: "x".repeat(2_000_000) });
	const [cid] = [...world.blocks.keys()] as [string];
	const outcome = await fetchCid(cid, { gateways: ["https://ipfs-one.test"], fetch: world.fetch });
	expect(outcome).toMatchObject({ status: "pending", failures: [{ error: expect.stringContaining("too_large") }] });
});

test("a proposal's HTML loses scripts, handlers, images and unsafe links", () => {
	const html = '<h2 style="x">T</h2><img src=x onerror=alert(1)><a href="javascript:alert(1)" onclick="x">a</a><a href="//evil.test">b</a><a href="https://ok.test">c</a><iframe src="https://evil.test">d</iframe><style>p{}</style>';
	const link = (href: string, text: string) => `<a${href} rel="noopener noreferrer nofollow" target="_blank">${text}</a>`;
	expect(sanitizeDescription(html)).toBe(`<h2>T</h2>${link("", "a")}${link("", "b")}${link(' href="https://ok.test"', "c")}d`);
});
