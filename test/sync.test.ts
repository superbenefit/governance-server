// sync() from chain logs to stored rows, and the API that serves them.
import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";
import { activityLogDocument, contractsDocument, daoDocument, membersDocument, proposalsDocument } from "../src/api/daoip2";
import type { MembersResponse } from "../src/api/members";
import type { ProposalDetailResponse, ProposalsResponse } from "../src/api/proposals";
import type { StatusResponse } from "../src/api/status";
import { EXECUTE_PROPOSAL_PERMISSION_ID } from "../src/sync/dao";
import { type SyncOptions, sync } from "../src/sync/sync";
import { ADMIN, COUNCIL, START, VOTING, type World, alice, bob, carol, smallDao } from "./world";

const run = (world: World, options: SyncOptions = {}) => sync(env, { fetch: world.fetch, log: () => {}, ...options });
const get = async <T>(path: string) => (await exports.default.fetch(`https://governance.test/api/v1/${path}`)).json<T>();
const chainProposals = async () => (await get<ProposalsResponse>("proposals")).proposals.filter(({ source }) => source === "aragon");
const statuses = async () => Object.fromEntries((await chainProposals()).map(({ slug, status }) => [slug, status]));

test("a run turns chain logs into the DAO's documents, in the shape DAOIP-2 asks for", async () => {
	const world = await smallDao();
	world.safes.set(bob, { owners: [alice, carol], threshold: 2 });
	world.propose(START + 5, COUNCIL, 7n, { metadata: await world.publish({ title: "Pay <b>Ana</b>", summary: "One payment", description: '<p onclick="x()">Hi</p><script>bad()</script>' }) });
	world.emit(START + 6, COUNCIL, "Approved", { proposalId: 7n, approver: alice });
	world.emit(START + 7, COUNCIL, "Approved", { proposalId: 7n, approver: bob });
	const executedTx = world.emit(START + 8, COUNCIL, "ProposalExecuted", { proposalId: 7n });

	expect(await run(world)).toMatchObject({ outcome: "synced", error: null, archived: 1, metadata_pending: 0 });

	expect(daoDocument.parse(await get("dao")).name).toBe("Test DAO");
	proposalsDocument.parse(await get("proposals"));
	activityLogDocument.parse(await get("activity"));
	contractsDocument.parse(await get("contracts"));
	membersDocument.parse(await get("members"));

	const { members } = await get<MembersResponse>("members");
	const roles = members.map(({ address, memberships }) => [address.toLowerCase(), memberships.map(({ role, weight }) => weight ?? role)]);
	expect(roles).toEqual([
		[alice, ["admin", "signer", "60"]],
		[bob, ["signer", "40"]],
		[carol, ["signer"]],
	]);
	expect(members.map(({ safe }) => safe)).toEqual([undefined, { owners: 2, threshold: 2 }, undefined]);

	const proposal = await get<ProposalDetailResponse>("proposals/GCP-1");
	expect(proposal).toMatchObject({ status: "EXECUTED", tally: { approvals: "2", minApprovals: "2" }, description: "<p>Hi</p>", evidence: { executed: { tx: executedTx } } });
	expect(proposal.activities?.map(({ kind }) => kind)).toEqual(["created", "approval", "approval", "executed"]);
});

test("a failed run keeps the last good data and says so, and the next run catches up", async () => {
	const world = await smallDao();
	await run(world);
	const before = [await get("members"), await get("proposals")];

	world.propose(START + 105, COUNCIL, 1n, { endBlock: START + 500 });
	world.head = START + 110;
	world.down.add("rpc-one.test").add("rpc-two.test");
	expect((await run(world)).outcome).toBe("failed");
	expect([await get("members"), await get("proposals")]).toEqual(before);
	expect((await get<StatusResponse>("status")).status.last_error).toMatch(/^pin: /);

	world.down.clear();
	expect(await run(world)).toMatchObject({ outcome: "synced", events: 1 });
	expect(await statuses()).toEqual({ "GCP-1": "OPEN" });
	expect((await get<StatusResponse>("status")).status.last_error).toBeUndefined();
});

test("a run that stops part of the way stores what it read, and the next one goes on from there", async () => {
	const world = await smallDao();
	world.head = START + 12_000;
	world.propose(START + 5_500, COUNCIL, 1n, { endBlock: START + 90_000 });
	world.propose(START + 11_000, COUNCIL, 2n, { endBlock: START + 90_000 });

	expect(await run(world, { maxChunks: 1 })).toMatchObject({ outcome: "partial", archived: null });
	expect(await statuses()).toEqual({});
	expect(await run(world)).toMatchObject({ outcome: "synced", events: 2 });
	expect(await statuses()).toEqual({ "GCP-1": "OPEN", "GCP-2": "OPEN" });
});

test("a finished proposal waits for its metadata before its final record is written", async () => {
	const world = await smallDao();
	await run(world);
	world.propose(START + 101, COUNCIL, 1n, { metadata: await world.publish({ title: "Late" }), endBlock: START + 102 });
	world.head = START + 120;
	world.down.add("ipfs-one.test").add("ipfs-two.test");

	expect(await run(world)).toMatchObject({ outcome: "synced", archived: 0, metadata_pending: 1 });
	expect(await chainProposals()).toMatchObject([{ slug: "GCP-1", status: "OPEN" }]);

	world.down.clear();
	expect(await run(world)).toMatchObject({ archived: 1, metadata_pending: 0 });
	expect(await chainProposals()).toMatchObject([{ slug: "GCP-1", status: "EXPIRED", name: "Late" }]);
});

test("an archived proposal keeps its record and its number when the tables are rebuilt", async () => {
	const world = await smallDao();
	world.votes.set(5n, { abstain: 1n, yes: 60n, no: 40n, hasSucceeded: true });
	world.propose(START + 5, VOTING, 5n, { endBlock: START + 20 });
	await run(world);
	const archived = await get("proposals/SBP-1");
	expect(archived).toMatchObject({ status: "ACCEPTED", tally: { abstain: "1", yes: "60", no: "40" } });

	world.propose(START + 101, VOTING, 6n, { endBlock: START + 900 });
	world.head = START + 110;
	world.votes.set(5n, { abstain: 0n, yes: 0n, no: 0n, hasSucceeded: false });
	expect(await run(world)).toMatchObject({ rebuilt: true });
	expect(await get("proposals/SBP-1")).toEqual(archived);
	expect(await statuses()).toEqual({ "SBP-1": "ACCEPTED", "SBP-2": "OPEN" });
});

test("a removed admin and signer are no longer listed", async () => {
	const world = await smallDao();
	world.revoke(START + 9, ADMIN, alice, EXECUTE_PROPOSAL_PERMISSION_ID);
	world.emit(START + 9, COUNCIL, "MembersRemoved", { members: [carol] });
	await run(world);
	const { members } = await get<MembersResponse>("members");
	expect(members.flatMap(({ address, memberships }) => memberships.map(({ role }) => `${address.toLowerCase().slice(0, 4)} ${role}`))).toEqual(["0xa1 signer", "0xa1 holder", "0xb2 signer", "0xb2 holder"]);
});
