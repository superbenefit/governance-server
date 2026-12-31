// ENS names of members, cells and cells' members.
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { type Hex, encodeErrorResult, parseAbi } from "viem";
import { ENS_REFRESH_SECONDS, resolveNames } from "../src/sync/ens";
import { RpcClient } from "../src/sync/rpc";
import { World, address } from "./world";

const [ONE, TWO, THREE] = [address("01"), address("02"), address("03")];
const NOW = 1_800_000_000;

/** A world with three people whose names are due. */
async function people(): Promise<World> {
	await env.DB.batch([ONE, TWO, THREE].map((person) => env.DB.prepare("INSERT INTO cell_members (account, address) VALUES ('0x', ?1)").bind(person)));
	const world = new World();
	world.names.set(ONE, "one.eth").set(TWO, "two.eth").set(THREE, "three.eth");
	return world;
}
const lookUp = (world: World, now = NOW, limit?: number) => resolveNames(RpcClient.fromEnv(env, { fetch: world.fetch }), env.DB, { now, limit });
const stored = async () => Object.fromEntries((await env.DB.prepare("SELECT address, ens FROM names").all<{ address: Hex; ens: string | null }>()).results.map(({ address, ens }) => [address, ens]));

test("a name is kept for a week, then looked up again, and a run picks up where the limit stopped the last one", async () => {
	const world = await people();
	world.names.delete(TWO);
	await lookUp(world, NOW, 2);
	expect(await stored()).toEqual({ [ONE]: "one.eth", [TWO]: null });

	world.names.clear();
	world.names.set(ONE, "new.eth").set(TWO, "two.eth").set(THREE, "three.eth");
	await lookUp(world, NOW + ENS_REFRESH_SECONDS - 1);
	expect(await stored()).toEqual({ [ONE]: "one.eth", [TWO]: null, [THREE]: "three.eth" });
	await lookUp(world, NOW + ENS_REFRESH_SECONDS);
	expect(await stored()).toEqual({ [ONE]: "new.eth", [TWO]: "two.eth", [THREE]: "three.eth" });
});

test("a Safe is told from a person, also for a name stored before accounts were checked", async () => {
	const world = await people();
	world.safes.set(TWO, { owners: [ONE, THREE], threshold: 2 });
	await env.DB.prepare("INSERT INTO names (address, ens, resolved_at) VALUES (?1, 'two.eth', ?2)").bind(TWO, NOW).run();
	await lookUp(world);
	const { results } = await env.DB.prepare("SELECT address, safe_owners, safe_threshold FROM names ORDER BY address").all();
	expect(results).toEqual([
		{ address: ONE, safe_owners: 0, safe_threshold: null },
		{ address: TWO, safe_owners: 2, safe_threshold: 2 },
		{ address: THREE, safe_owners: 0, safe_threshold: null },
	]);
});

test("a lookup that gets no answer is not stored as having no name, and keeps the name it had", async () => {
	const world = await people();
	await lookUp(world, NOW, 1);
	world.down.add("rpc-one.test").add("rpc-two.test");
	expect((await lookUp(world, NOW + ENS_REFRESH_SECONDS)).failed).toMatchObject({ address: TWO, error: expect.stringContaining("503") });
	expect(await stored()).toEqual({ [ONE]: "one.eth" });
});

test("an address whose resolver sends the server to another web address has no name, and that address is not asked", async () => {
	const world = await people();
	const data = encodeErrorResult({
		abi: parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
		args: [ONE, ["https://chosen-by-a-contract.test/{data}"], "0x", "0x00000000", "0x"],
	});
	world.rpc = (_host, method) => (method === "eth_call" ? { error: { code: 3, message: "execution reverted", data } } : undefined);
	await lookUp(world, NOW, 1);
	expect(await stored()).toEqual({ [ONE]: null });
	expect(new Set(world.requests)).toEqual(new Set(["rpc-one.test"]));
});
