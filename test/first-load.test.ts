// The first load, as the Workflow that a person starts.
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
import type { MembersResponse } from "../src/api/members";
import { REPO, SITE_HOOK, START, TOKEN, type World, address, alice, cellFile, daoWithCells, file } from "./world";

const ALPHA = address("aa");
const get = async <T>(path: string) => (await exports.default.fetch(`https://governance.test/api/v1/${path}`)).json<T>();

/** Runs the Workflow to its end without its waits. */
async function firstLoad(world: World, status: "complete" | "errored"): Promise<unknown> {
	vi.stubGlobal("fetch", world.fetch);
	vi.spyOn(console, "log").mockImplementation(() => {});
	await using workflows = await introspectWorkflow(env.FIRST_LOAD);
	await workflows.modifyAll(async (m) => {
		await m.disableSleeps();
		await m.disableRetryDelays();
	});
	await env.FIRST_LOAD.create();
	const [instance] = await workflows.get();
	if (!instance) throw new Error("the Workflow did not start");
	await instance.waitForStatus(status);
	return status === "complete" ? instance.getOutput() : (await instance.getError()).message;
}

async function daoWithAlpha(): Promise<World> {
	const world = await daoWithCells([ALPHA]);
	world.safes.set(ALPHA, { owners: [alice], threshold: 1 });
	world.repos.set(REPO, { "index.md": file({ title: "Governance" }), "cells/alpha.md": cellFile("Alpha", ALPHA), "cells/broken.md": "No front matter." });
	return world;
}

test("it fills empty tables, every name included, asks the sites to rebuild once, and changes nothing the second time", async () => {
	const world = await daoWithAlpha();
	const holders = Array.from({ length: 30 }, (_, i) => address((16 + i).toString(16)));
	for (const [i, holder] of holders.entries()) {
		world.emit(START + 7, TOKEN, "Transfer", { from: address("00"), to: holder, value: 1n });
		world.names.set(holder, `holder-${i}.eth`);
	}
	expect(await firstLoad(world, "complete")).toMatchObject({
		refused_cell_files: ["cells/broken.md: no front matter"],
		rows: { documents: 1, cells: 1, cell_members: 1 },
		sites_rebuilding: ["governance site"],
	});
	const { members } = await get<MembersResponse>("members");
	expect(members.filter(({ ensName }) => ensName?.startsWith("holder-"))).toHaveLength(holders.length);
	expect(world.builds).toEqual([SITE_HOOK]);

	expect(await firstLoad(world, "complete")).toMatchObject({ sites_rebuilding: [] });
	expect(world.builds).toEqual([SITE_HOOK]);
});

test.each([
	["Ethereum", ["rpc-one.test", "rpc-two.test"], ["members", "proposals"], /Ethereum sync: pin: /],
	["GitHub", ["github.com"], ["members", "proposals", "documents"], /documents: .*HTTP 503/],
])("when %s doesn't answer it ends with an error that says so, keeps what it had and asks no site to rebuild", async (_, hosts, sources, reason) => {
	const world = await daoWithAlpha();
	await firstLoad(world, "complete");
	const read = () => Promise.all(sources.map(get));
	const before = await read();
	world.builds.length = 0;

	for (const host of hosts) world.down.add(host);
	world.repos.set(REPO, { ...world.repos.get(REPO), "index.md": file({ title: "Changed" }) });
	world.head += 10;
	expect(await firstLoad(world, "errored")).toMatch(reason);
	expect(await read()).toEqual(before);
	expect(world.builds).toEqual([]);
});
