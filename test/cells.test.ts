// Cell files, the cells' own repositories and accounts, and the API that serves them.
import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";
import type { CellEntry } from "../src/api/cells";
import type { DocumentsResponse } from "../src/api/documents";
import type { StatusResponse } from "../src/api/status";
import { parseCellFile } from "../src/cells/files";
import { type RefreshOptions, refresh } from "../src/cells/refresh";
import { sync } from "../src/sync/sync";
import { REPO, type World, address, alice, bob, carol, cellFile, daoWithCells, file } from "./world";

const [ALPHA, BETA, GAMMA] = [address("aa"), address("bb"), address("cc")];
const OWN = "alpha-cell/governance";

const quiet = { log: () => {} };
const load = (world: World, options: RefreshOptions = {}) => refresh(env, { fetch: world.fetch, ...quiet, ...options });
const get = async <T>(path: string) => (await exports.default.fetch(`https://governance.test/api/v1/${path}`)).json<T>();
const status = async () => (await get<StatusResponse>("status")).status;
const cells = async () => Object.fromEntries((await get<{ cells: CellEntry[] }>("cells")).cells.map((cell) => [cell.slug, cell]));
const owners = (cell?: CellEntry) => cell?.members.map(({ address }) => address.toLowerCase());

/** Alpha and beta have files and Safes, alpha names its own repository, and gamma only signs. */
async function threeCells(): Promise<World> {
	const world = await daoWithCells([ALPHA, GAMMA]);
	world.names.set(ALPHA, "alpha.eth");
	world.safes.set(ALPHA, { owners: [alice, bob], threshold: 2 });
	world.safes.set(BETA, { owners: [ALPHA, carol], threshold: 1 });
	world.repos.set(REPO, { "index.md": file({ title: "Governance" }), "cells/alpha.md": cellFile("Alpha", ALPHA, { repo: OWN }), "cells/beta.md": cellFile("Beta", BETA) });
	world.repos.set(OWN, { "index.md": file({ title: "Alpha's governance" }), "policies/pay.md": file({ title: "Pay" }) });
	await sync(env, { fetch: world.fetch, ...quiet });
	return world;
}

const edit = (world: World, repo: string, files: Record<string, string>) => world.repos.set(repo, { ...world.repos.get(repo), ...files });

test("cells come from their files and from the signers, with the owners of their Safes and the cells among them", async () => {
	const world = await threeCells();
	edit(world, REPO, { "cells/beta.md": cellFile("Beta", BETA, { members: { source: "safe", cells: ["alpha", "no-such-cell"] } }), "cells/README.md": "A note." });
	world.safes.set(BETA, { owners: [carol], threshold: 1 });
	world.daoUris.set("alpha.eth", "https://governance.superbenefit.org/api/v1/cells/alpha");
	await load(world);

	const { alpha, beta, [GAMMA]: gamma } = await cells();
	expect(alpha).toMatchObject({ name: "Alpha", state: "linked", ensName: "alpha.eth", source: "safe", threshold: 2 });
	expect(owners(alpha)).toEqual([alice, bob]);
	expect(alpha?.memberOf.map(({ name }) => name)).toEqual(["Test DAO", "Beta"]);
	expect(beta).toMatchObject({ state: "set-up", members: [{ source: "file", cell: { slug: "alpha" } }, { source: "safe" }] });
	expect(beta?.memberOf).toEqual([]);
	expect(gamma).toMatchObject({ state: "detected", members: [] });
	expect((await status()).cell_repositories.flatMap(({ file_errors }) => file_errors)).toEqual([]);
});

test.each([
	["a misspelled key", "cells/a.md", { descripton: "x" }, /descripton/],
	["another chain's account", "cells/a.md", { account: "eip155:10:0x52908400098527886E0F7030069857D2E4169EE7" }, /account: must be a CAIP-10 id on Ethereum/],
	["an address that was mistyped", "cells/a.md", { account: "eip155:1:0x52908400098527886E0F7030069857D2E4169Ee7" }, /checksum/],
	["a website that is not https", "cells/a.md", { website: "javascript:alert(1)" }, /website/],
	["self-hosting without a document", "cells/a.md", { hosting: "self" }, /daoURI/],
	["a name that is an address", `cells/${ALPHA}.md`, {}, /file's name/],
])("a cell file with %s is refused with the reason", (_, path, extra, reason) => {
	expect(() => parseCellFile(path, cellFile("A", ALPHA, extra))).toThrow(reason);
});

test("a cell file that stops being valid keeps its last good version, and the status says why", async () => {
	const world = await threeCells();
	await load(world);
	edit(world, REPO, { "cells/alpha.md": cellFile("Renamed", ALPHA, { repo: OWN, colour: "red" }), "cells/beta.md": cellFile("Beta, renamed", BETA) });
	await load(world);

	expect(await cells()).toMatchObject({ alpha: { name: "Alpha" }, beta: { name: "Beta, renamed" } });
	expect((await status()).cell_repositories[0]?.file_errors).toEqual([expect.stringMatching(/^cells\/alpha\.md: .*colour/)]);
});

test("a cell's own repository adds cells of its own, and can't change another repository's cell or name a repository", async () => {
	const world = await threeCells();
	await load(world);
	const before = await cells();
	edit(world, OWN, {
		"cells/child.md": cellFile("Child", address("d1")),
		"cells/beta.md": cellFile("Taken over", address("d2")),
		"cells/same-account.md": cellFile("Taken over", BETA),
		"cells/reader.md": cellFile("Reader", address("d3"), { repo: "someone/else" }),
	});
	await load(world);

	const { child, ...others } = await cells();
	expect(child?.name).toBe("Child");
	const settled = ({ readAt: _, ...cell }: CellEntry) => cell;
	expect(Object.values(others).map(settled)).toEqual(Object.values(before).map(settled));
	const own = (await status()).cell_repositories.find(({ cell }) => cell === "alpha");
	expect(own?.file_errors).toEqual([
		"cells/beta.md: the slug beta is already used by another cell",
		"cells/same-account.md: account: already used by the cell beta",
		`cells/reader.md: repo: only a cell file in ${REPO} can name a repository`,
	]);
	expect(world.requests.filter((host) => host === "github.com")).toHaveLength(4);
});

test("a cell's repository is dropped, with its cells and documents, when no cell names it any more", async () => {
	const world = await threeCells();
	edit(world, OWN, { "cells/child.md": cellFile("Child", address("d1")) });
	await load(world);
	expect((await get<DocumentsResponse>("cells/alpha/documents")).documents.map(({ path }) => path)).toEqual(["index.md", "policies/pay.md"]);

	edit(world, REPO, { "cells/alpha.md": cellFile("Alpha", ALPHA) });
	await load(world);
	expect(Object.keys(await cells())).toEqual(["alpha", "beta", GAMMA]);
	expect(await get("cells/alpha/documents")).toMatchObject({ error: expect.anything() });
	expect(await env.DB.prepare("SELECT count(*) AS left_behind FROM cell_documents").first()).toEqual({ left_behind: 0 });
});

test("an account that can't be read keeps its last members and says so, and the other cells are read", async () => {
	const world = await threeCells();
	await load(world);
	world.safes.set(ALPHA, { owners: [alice], threshold: 1 }).set(BETA, { owners: [bob], threshold: 1 });
	world.rpc = (_host, method, params) => (method === "eth_call" && (params[0] as { to: string }).to.toLowerCase() === ALPHA ? { error: { code: -32000, message: "header not found" } } : undefined);
	await load(world);

	const { alpha, beta } = await cells();
	expect(owners(alpha)).toEqual([alice, bob]);
	expect(alpha?.error).toContain("header not found");
	expect(owners(beta)).toEqual([bob]);
	expect(beta?.error).toBeUndefined();
	expect((await status()).unread_cells).toEqual([]);
});

test("a cell whose account was never read says that its members are not known, not that it has none", async () => {
	const world = await threeCells();
	world.down.add("rpc-one.test").add("rpc-two.test");
	await load(world);
	expect((await cells()).alpha).toMatchObject({ name: "Alpha", members: [], error: expect.stringContaining("has not been read from Ethereum yet") });
	expect((await status()).unread_cells.map(({ slug }) => slug)).toEqual(["alpha", "beta", GAMMA]);
});

test("an account that is no Safe is not shown as a cell without members", async () => {
	const world = await threeCells();
	world.safes.delete(BETA);
	await load(world);
	expect((await cells()).beta).toMatchObject({ error: "the account is not a Safe" });
	expect((await cells()).beta?.source).toBeUndefined();
});

test("a cell that hosts its own document is described by it, and keeps the last good one when it breaks", async () => {
	const world = await threeCells();
	const daoURI = "https://beta.test/dao.json";
	const own = { "@context": "https://www.daostar.org/schemas", type: "Entity", name: "Beta by itself", description: "Ours." };
	edit(world, REPO, { "cells/beta.md": cellFile("Beta", BETA, { hosting: "self", daoURI }) });
	world.pages.set(daoURI, own);
	await load(world);
	expect((await cells()).beta).toMatchObject({ state: "self-hosted", name: "Beta by itself", daoURI });

	world.pages.set(daoURI, { ...own, name: 5 });
	await load(world);
	expect((await cells()).beta).toMatchObject({ state: "self-hosted", name: "Beta by itself", error: expect.stringContaining("not a DAOIP-2 document") });
});
