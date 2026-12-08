import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	EVENTS_BY_TOPIC,
	LogDecodeError,
	SOURCE_EVENTS,
	SOURCE_TOPICS,
	decodeLog,
	rpcLog,
	topicsFor,
} from "../src/sync/events";
import fixture from "./fixtures/aragon/logs.json";

// test/fixtures/aragon/logs.json holds one real log per tracked event that
// sb.dao.eth has emitted (fetched with eth_getLogs from Pocket), and
// synthetic logs, encoded from the vendored ABIs, for the events it has not.

const DAO = "0x652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd";
const PSP = "0xe978942c691e43f65c1b7c7f8f1dc8cdf061b13f";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const TOKEN_VOTING = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const TOKEN = "0x55f4a38deb10823ebcd01433df4ed037733c2268";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const PLUGIN_REPO_ADMIN = "0xa4371a239d08bfba6e8894eccf8466c6323a52c3";
const DEPLOYER = "0x246503df057a9a85e0144b6867a828c99676128b";
const SIGNERS = {
	a: "0x042711077275b356e979f0a39f3be2c3adc2a0f7",
	b: "0xa589683e494a29db6732e61ac015ced99ff4b961",
	c: "0x97f752e1d5f64ca932c32dbff82f4c92710bee54",
	d: "0x6c7c3806b3cae601b1d99c017e4592753ba8d41e",
	e: "0x66ab0bc088212195b0d9e9feb12f3f93ff6f8ff1",
	f: "0xfc46a9249f55616432c24efc518bc21b22e25410",
};
const ZERO = "0x0000000000000000000000000000000000000000";
const GCP_1 = "18005928798377252356951019107051611489759338259466307947202368285118319571122";
const ADMIN_1 = "52431532506914813404017441398480219233745584163573552168087418299770505476222";
// keccak256("ROOT_PERMISSION"): the deployer holds it during DAO creation and the PSP while it applies an install.
const ROOT_PERMISSION_ID = "0x815fe80e4b37c8582a3b773d1d7071f983eacfd56b5965db654f3087c25ada33";

type Expected = { address: string; args: Record<string, unknown> };

// Expected name, emitter and arguments for every fixture log, in fixture
// order. Values were checked against the research notes and other fixtures:
// the six GC signers (members_gc.json), 3-of-6, TokenVoting 50%/10%/14 days
// with a 10,000 SPRB proposer minimum, the condition's setMetadata selector.
const EXPECTED: Record<string, Expected[]> = {
	Granted: [
		{
			address: DAO,
			args: { permissionId: ROOT_PERMISSION_ID, here: DEPLOYER, where: DAO, who: DEPLOYER, condition: "0x0000000000000000000000000000000000000002" },
		},
	],
	Revoked: [{ address: DAO, args: { permissionId: ROOT_PERMISSION_ID, here: DEPLOYER, where: DAO, who: PSP } }],
	MetadataSet: [
		{ address: DAO, args: { metadata: hex("ipfs://QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr") } },
		{ address: GCP, args: { metadata: hex("ipfs://QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K") } },
	],
	Executed: [
		{
			address: DAO,
			args: {
				actor: ADMIN,
				callId: "0x73eb321ca56aad22ddee66a103c4100275adf6bb00d8050d933ffa11fa97387e",
				actions: [
					{
						to: DAO,
						value: "0",
						// grant(where = Admin plugin, who = admin, keccak256("EXECUTE_PROPOSAL_PERMISSION"))
						data: `0xd68bad2c000000000000000000000000${ADMIN.slice(2)}000000000000000000000000${SIGNERS.d.slice(2)}f281525e53675515a6ba7cc7bea8a81e649b3608423ee2d73be1752cea887889`,
					},
				],
				allowFailureMap: "0",
				failureMap: "0",
				execResults: ["0x"],
			},
		},
	],
	NewURI: [{ address: DAO, args: { daoURI: "" } }],
	InstallationPrepared: [
		{
			address: PSP,
			args: {
				sender: DEPLOYER,
				dao: DAO,
				preparedSetupId: "0x58b50ca0be05f16720f719105b6229631bcdadcf3beead2c9a7966e21060cb2a",
				pluginSetupRepo: PLUGIN_REPO_ADMIN,
				versionTag: { release: "1", build: "2" },
				plugin: ADMIN,
			},
		},
	],
	InstallationApplied: [
		{
			address: PSP,
			args: {
				dao: DAO,
				plugin: ADMIN,
				preparedSetupId: "0x58b50ca0be05f16720f719105b6229631bcdadcf3beead2c9a7966e21060cb2a",
				appliedSetupId: "0xb8919b4cebb6bd08d6469ec61e857f271bf8abbfa40867e65544fcc8d59c5164",
			},
		},
	],
	UpdateApplied: [
		{ address: PSP, args: { dao: DAO, plugin: GCP, preparedSetupId: `0x${"11".repeat(32)}`, appliedSetupId: `0x${"22".repeat(32)}` } },
	],
	UninstallationApplied: [{ address: PSP, args: { dao: DAO, plugin: GCP, preparedSetupId: `0x${"33".repeat(32)}` } }],
	ProposalCreated: [
		{
			address: ADMIN,
			args: {
				proposalId: ADMIN_1,
				creator: SIGNERS.a,
				startDate: "1793654723",
				endDate: "1793654723",
				metadata: hex("ipfs://QmPp5PmAiT81F5TXesJQzH5gCS29becUHHD2LAy5dqH7SJ"),
				allowFailureMap: "0",
			},
		},
		{
			address: GCP,
			args: {
				proposalId: GCP_1,
				creator: SIGNERS.a,
				startDate: "1796070443",
				endDate: "1796848004",
				metadata: hex("ipfs://QmfT22eQJHTukxjrsK4cKmwhXiMsy1ijXKcbG1oLBpd8g3"),
				allowFailureMap: "0",
			},
		},
	],
	ProposalExecuted: [{ address: ADMIN, args: { proposalId: ADMIN_1 } }],
	TargetSet: [{ address: ADMIN, args: { newTargetConfig: { target: ZERO, operation: "0" } } }],
	Upgraded: [{ address: GCP, args: { implementation: "0x517bd0e1fbe9ddf828fd139b19cf9f434da94371" } }],
	Approved: [{ address: GCP, args: { proposalId: GCP_1, approver: SIGNERS.a } }],
	MembersAdded: [{ address: GCP, args: { members: [SIGNERS.a, SIGNERS.b, SIGNERS.c, SIGNERS.d, SIGNERS.e, SIGNERS.f] } }],
	MembersRemoved: [{ address: GCP, args: { members: [SIGNERS.f, SIGNERS.a] } }],
	MultisigSettingsUpdated: [{ address: GCP, args: { onlyListed: true, minApprovals: "3" } }],
	VoteCast: [
		{
			address: TOKEN_VOTING,
			args: {
				proposalId: (2n ** 200n + 12345n).toString(),
				voter: SIGNERS.d,
				voteOption: "2",
				votingPower: "10000000000000000000001",
			},
		},
	],
	VotingSettingsUpdated: [
		{
			address: TOKEN_VOTING,
			args: {
				votingMode: "2",
				supportThreshold: "500000",
				minParticipation: "100000",
				minDuration: "1209600",
				minProposerVotingPower: "10000000000000000000000",
			},
		},
	],
	VotingMinApprovalUpdated: [{ address: TOKEN_VOTING, args: { minApprovals: "0" } }],
	Transfer: [{ address: TOKEN, args: { from: ZERO, to: SIGNERS.f, value: "55250000000000000000000" } }],
	DelegateChanged: [{ address: TOKEN, args: { delegator: SIGNERS.f, fromDelegate: ZERO, toDelegate: SIGNERS.f } }],
	DelegateVotesChanged: [{ address: TOKEN, args: { delegate: SIGNERS.f, previousBalance: "0", newBalance: "55250000000000000000000" } }],
	SelectorAllowed: [{ address: CONDITION, args: { selector: "0xee57e36f", where: DAO } }],
	SelectorDisallowed: [{ address: CONDITION, args: { selector: "0xee57e36f", where: DAO } }],
	NativeTransfersAllowed: [{ address: CONDITION, args: { where: DAO } }],
	NativeTransfersDisallowed: [{ address: CONDITION, args: { where: DAO } }],
};

function hex(text: string): string {
	return `0x${[...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const allLogs = [...fixture.logs, ...fixture.synthetic];

describe("decodeLog", () => {
	it("has a fixture and an expectation for every event in the plan's table", () => {
		const planEvents = new Set(Object.values(SOURCE_EVENTS).flat());
		expect(new Set(Object.keys(EXPECTED))).toEqual(planEvents);
		expect(new Set(allLogs.map((log) => log.event))).toEqual(planEvents);
	});

	for (const [name, expected] of Object.entries(EXPECTED)) {
		it(`decodes ${name}`, () => {
			const logs = allLogs.filter((log) => log.event === name);
			expect(logs.length).toBe(expected.length);
			logs.forEach((raw, index) => {
				const log = rpcLog.parse(raw);
				const row = decodeLog(log);
				const want = expected[index] as Expected;
				expect(row).not.toBeNull();
				expect(row?.name).toBe(name);
				expect(row?.address).toBe(want.address);
				expect(JSON.parse(row?.args ?? "null")).toMatchObject(want.args);
				expect(row).toMatchObject({
					block: Number.parseInt(raw.blockNumber, 16),
					log_index: Number.parseInt(raw.logIndex, 16),
					tx: raw.transactionHash.toLowerCase(),
					data: raw.data.toLowerCase(),
				});
				expect(JSON.parse(row?.topics ?? "null")).toEqual(raw.topics.map((topic) => topic.toLowerCase()));
			});
		});
	}

	it("decodes every argument, not just the expected ones", () => {
		for (const raw of allLogs) {
			const row = decodeLog(rpcLog.parse(raw));
			const event = EVENTS_BY_TOPIC.get(raw.topics[0] as `0x${string}`);
			expect(Object.keys(JSON.parse(row?.args ?? "{}"))).toEqual(event?.inputs.map((input) => input.name));
		}
	});

	it("matches the topic0 of every real log to the plan event it came from", () => {
		for (const raw of fixture.logs) {
			const sources = (Object.keys(SOURCE_EVENTS) as (keyof typeof SOURCE_EVENTS)[]).filter((source) =>
				(SOURCE_EVENTS[source] as readonly string[]).includes(raw.event),
			);
			expect(sources.length).toBeGreaterThan(0);
			for (const source of sources) expect(SOURCE_TOPICS[source]).toContain(raw.topics[0]);
		}
	});

	it("round-trips uint256 values above 2^53 through args JSON and the events table", async () => {
		const transfer = decodeLog(rpcLog.parse(fixture.logs.find((log) => log.event === "Transfer")));
		const vote = decodeLog(rpcLog.parse(fixture.synthetic.find((log) => log.event === "VoteCast")));
		expect(transfer && vote).toBeTruthy();
		if (!transfer || !vote) return;

		for (const row of [transfer, vote]) {
			await env.DB.prepare(
				"INSERT OR REPLACE INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
				.bind(row.block, 1_765_000_000, row.log_index, row.tx, row.address, row.name, row.args, row.topics, row.data)
				.run();
		}
		const stored = await env.DB.prepare("SELECT args FROM events WHERE block = ? AND log_index = ?")
			.bind(transfer.block, transfer.log_index)
			.first<{ args: string }>();
		const storedVote = await env.DB.prepare("SELECT args FROM events WHERE block = ? AND log_index = ?")
			.bind(vote.block, vote.log_index)
			.first<{ args: string }>();

		const value = 55_250_000_000_000_000_000_000n;
		expect(value > 2n ** 53n).toBe(true);
		expect(BigInt(JSON.parse(stored?.args ?? "{}").value)).toBe(value);
		expect(BigInt(JSON.parse(storedVote?.args ?? "{}").proposalId)).toBe(2n ** 200n + 12345n);
		expect(BigInt(JSON.parse(storedVote?.args ?? "{}").votingPower)).toBe(10n ** 22n + 1n);
	});

	it("does not decode or throw on an unknown topic0", () => {
		const untracked = rpcLog.parse(fixture.untracked);
		expect(EVENTS_BY_TOPIC.has(untracked.topics[0] as `0x${string}`)).toBe(false);
		expect(decodeLog(untracked)).toBeNull();
		expect(decodeLog({ ...untracked, topics: [`0x${"00".repeat(32)}`] })).toBeNull();
		expect(decodeLog({ ...untracked, topics: [] })).toBeNull();
	});

	it("throws LogDecodeError when a tracked event's topics or data do not match its ABI", () => {
		const transfer = rpcLog.parse(fixture.logs.find((log) => log.event === "Transfer"));
		expect(() => decodeLog({ ...transfer, data: "0x" })).toThrow(LogDecodeError);
		expect(() => decodeLog({ ...transfer, topics: transfer.topics.slice(0, 2) })).toThrow(LogDecodeError);
	});
});

describe("rpcLog", () => {
	it("lowercases the hex fields and parses positions", () => {
		const raw = fixture.logs.find((log) => log.event === "Upgraded");
		const log = rpcLog.parse({ ...raw, address: "0x05e781bDa6365D97bF80bF053E39d9490D1e6020" });
		expect(log.address).toBe(GCP);
		expect(typeof log.blockNumber).toBe("number");
		expect(typeof log.logIndex).toBe("number");
	});

	it("rejects a malformed log", () => {
		const raw = fixture.logs[0];
		expect(rpcLog.safeParse({ ...raw, address: "0x1234" }).success).toBe(false);
		expect(rpcLog.safeParse({ ...raw, data: "0x123" }).success).toBe(false);
		expect(rpcLog.safeParse({ ...raw, blockNumber: undefined }).success).toBe(false);
	});
});

describe("topic0 lists", () => {
	it("cover every event of every source", () => {
		for (const [source, names] of Object.entries(SOURCE_EVENTS)) {
			const topics = SOURCE_TOPICS[source as keyof typeof SOURCE_EVENTS];
			expect(topics.map((topic) => EVENTS_BY_TOPIC.get(topic)?.name).sort()).toEqual([...names].sort());
		}
	});

	it("are known values for a sample of events", () => {
		expect(SOURCE_TOPICS.token).toContain("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
		expect(SOURCE_TOPICS.dao).toContain("0x0f579ad49235a8c1fd9041427e7067b1eb10926bbed380bf6fabc73e0e807644");
	});

	it("merge without duplicates", () => {
		const merged = topicsFor(["dao", "plugin", "multisig"]);
		expect(new Set(merged).size).toBe(merged.length);
		// MetadataSet is shared by the DAO and the plugins.
		expect(merged.length).toBe(SOURCE_TOPICS.dao.length + SOURCE_TOPICS.plugin.length + SOURCE_TOPICS.multisig.length - 1);
	});
});
