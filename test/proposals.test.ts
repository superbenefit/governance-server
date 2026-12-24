// Outcomes, votes, numbering and types of proposals, from stored events.
import { encodeFunctionData } from "viem";
import { expect, test } from "vitest";
import { daoAbi, governanceErc20Abi, multisigAbi } from "../abi";
import { derive } from "../src/sync/apply";
import { type ArchiveCandidate, finalRecord, finishedCandidates } from "../src/sync/archive";
import { DAO_ADDRESS } from "../src/sync/dao";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { declaredType } from "../src/sync/proposal-type";
import { ADMIN, COUNCIL, START, VOTING, type World, address, alice, bob, carol, smallDao, timeOf } from "./world";

const eventsOf = (world: World): TimedEvent[] => decodeTimed(world.logs.map((log) => ({ ...rpcLog.parse(log), time: timeOf(Number(log.blockNumber)) })));
const candidate = (plugin: ArchiveCandidate["plugin"], kind: string, proposalId: bigint, endBlock = START + 20): ArchiveCandidate => ({ plugin, kind, proposal_id: String(proposalId), slug: "X-1", end_date: timeOf(endBlock), supported: 1, pending: 0 });
const passed = { tally: { abstain: 0n, yes: 60n, no: 40n }, hasSucceeded: true };

test("a multisig proposal nobody executed expires, counted against the approvals needed when it was made", async () => {
	const world = await smallDao();
	world.propose(START + 5, COUNCIL, 1n);
	world.emit(START + 6, COUNCIL, "Approved", { proposalId: 1n, approver: alice });
	world.emit(START + 7, COUNCIL, "MultisigSettingsUpdated", { onlyListed: true, minApprovals: 3 });
	const record = finalRecord(candidate(COUNCIL, "multisig", 1n), eventsOf(world));
	expect(record.status).toBe("EXPIRED");
	expect(JSON.parse(record.tally ?? "")).toEqual({ approvals: "1", minApprovals: "2" });
});

test("a token vote is executed, accepted or rejected", async () => {
	const world = await smallDao();
	world.propose(START + 5, VOTING, 1n);
	const vote = candidate(VOTING, "tokenVoting", 1n);
	expect(finalRecord(vote, eventsOf(world), passed).status).toBe("ACCEPTED");
	expect(finalRecord(vote, eventsOf(world), { ...passed, hasSucceeded: false }).status).toBe("REJECTED");
	world.emit(START + 30, VOTING, "ProposalExecuted", { proposalId: 1n });
	expect(finalRecord(vote, eventsOf(world), passed).status).toBe("EXECUTED");
});

test("only the last vote of each member counts, and a creator's vote logged before the proposal is kept", async () => {
	const world = await smallDao();
	world.emit(START + 5, VOTING, "VoteCast", { proposalId: 1n, voter: alice, voteOption: 2, votingPower: 60n });
	world.propose(START + 5, VOTING, 1n);
	world.emit(START + 6, VOTING, "VoteCast", { proposalId: 1n, voter: bob, voteOption: 2, votingPower: 40n });
	world.emit(START + 7, VOTING, "VoteCast", { proposalId: 1n, voter: alice, voteOption: 3, votingPower: 60n });
	const votes = finalRecord(candidate(VOTING, "tokenVoting", 1n), eventsOf(world), passed).activities.filter(({ kind }) => kind === "vote");
	expect(votes.map(({ member, option, current }) => [member, option, current])).toEqual([
		[alice, "2", 0],
		[bob, "2", 1],
		[alice, "3", 1],
	]);
});

test("a proposal is finished once its end date has passed or it was executed", async () => {
	const world = await smallDao();
	world.propose(START + 5, COUNCIL, 1n);
	world.emit(START + 6, COUNCIL, "ProposalExecuted", { proposalId: 1n });
	const executed = candidate(COUNCIL, "multisig", 1n);
	const waiting = candidate(COUNCIL, "multisig", 2n);
	const finishedAt = (time: number) => finishedCandidates([executed, waiting, { ...waiting, pending: 1 }], eventsOf(world), time);
	expect(finishedAt(timeOf(START + 20))).toEqual([executed]);
	expect(finishedAt(timeOf(START + 20) + 1)).toEqual([executed, waiting]);
});

test("numbers go on after archived proposals, and a number is never used twice", async () => {
	const world = await smallDao();
	for (const id of [1n, 2n, 3n]) world.propose(START + 5, COUNCIL, id);
	const metadata = new Map([...world.blocks.keys()].map((cid) => [cid, '{"processKey":"GCP"}']));
	const archived = [{ plugin: COUNCIL, proposal_id: "2", slug: "GCP-1" }];
	expect(derive(eventsOf(world), metadata, archived).proposals.map(({ proposal_id, slug }) => [proposal_id, slug])).toEqual([
		["1", "GCP-2"],
		["3", "GCP-3"],
	]);
});

test("tokens moved away or delegated change who holds and who votes", async () => {
	const world = await smallDao();
	const token = address("7e");
	world.emit(START + 5, token, "Transfer", { from: bob, to: carol, value: 40n });
	world.emit(START + 5, token, "DelegateVotesChanged", { delegate: bob, previousBalance: 40n, newBalance: 0n });
	world.emit(START + 6, token, "DelegateChanged", { delegator: carol, fromDelegate: address("00"), toDelegate: alice });
	world.emit(START + 6, token, "DelegateVotesChanged", { delegate: alice, previousBalance: 60n, newBalance: 100n });
	const holders = derive(eventsOf(world), new Map()).members.filter(({ role }) => role === "holder");
	expect(holders.map(({ address: member, balance, weight, delegate }) => [member, balance, weight, delegate])).toEqual([
		[alice, "60", "100", alice],
		[carol, "40", "0", alice],
	]);
});

test("a condition's allowed calls are those allowed and not taken back", async () => {
	const world = await smallDao();
	const condition = address("cd");
	const permission = `0x${"11".repeat(32)}` as const;
	world.emit(START + 5, condition, "SelectorAllowed", { selector: "0xee57e36f", where: DAO_ADDRESS });
	world.emit(START + 5, condition, "SelectorAllowed", { selector: "0x12345678", where: DAO_ADDRESS });
	world.grant(START + 6, DAO_ADDRESS, VOTING, permission, condition);
	world.emit(START + 7, condition, "SelectorDisallowed", { selector: "0x12345678", where: DAO_ADDRESS });
	const row = derive(eventsOf(world), new Map()).permissions.find(({ permission_id }) => permission_id === permission);
	expect(row?.condition_addr).toBe(condition);
	expect(JSON.parse(row?.condition_state ?? "")).toEqual({ selectors: [{ where: DAO_ADDRESS, selector: "0xee57e36f", function: "setMetadata" }], nativeTransfers: [] });
});

test("a plugin moved to a build the server has no ABI for is marked unsupported", async () => {
	const world = await smallDao();
	world.emit(START + 9, COUNCIL, "Upgraded", { implementation: address("ee") });
	expect(derive(eventsOf(world), new Map()).plugins.map(({ kind, supported }) => [kind, supported])).toEqual([
		["admin", 1],
		["multisig", 0],
		["tokenVoting", 1],
	]);
});

test.each([
	["Proposal type: treasury/grant", "treasury/grant", []],
	["<p><strong>Proposal type:</strong> Metagov/Small-Change</p>", "metagov/small-change", []],
	["Proposal type: treasure/grant\nProposal type: treasury/budget", "treasury/budget", ["treasure/grant"]],
	["Other types: treasury/budget", null, []],
])("the declared type in %j", (text, type, invalid) => {
	expect(declaredType(text)).toEqual({ type, invalid });
});

test("without a declaration, the type comes from the most far-reaching action", async () => {
	const world = await smallDao();
	const call = (to: `0x${string}`, data: `0x${string}`, value = 0n) => ({ to, data, value });
	const mint = call(address("7e"), encodeFunctionData({ abi: governanceErc20Abi, functionName: "mint", args: [alice, 1n] }));
	const addSigner = call(COUNCIL, encodeFunctionData({ abi: multisigAbi, functionName: "addAddresses", args: [[carol]] }));
	const grant = (where: `0x${string}`) => call(DAO_ADDRESS, encodeFunctionData({ abi: daoAbi, functionName: "grant", args: [where, carol, `0x${"22".repeat(32)}`] }));
	const cases = [[], [call(carol, "0x", 1n)], [mint], [mint, addSigner], [addSigner, grant(ADMIN)]];
	cases.forEach((actions, i) => world.propose(START + 5, COUNCIL, BigInt(i), { actions }));
	const { proposals } = derive(eventsOf(world), new Map());
	expect(proposals.map(({ proposal_type }) => proposal_type)).toEqual([null, "treasury/other", "treasury/other", "metagov/small-change", "metagov/major-change"]);
});
