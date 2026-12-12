import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics, stringToHex } from "viem";
import { describe, expect, it } from "vitest";
import { multisigAbi, tokenVotingAbi } from "../abi";
import { derive, metadataCid, rebuild } from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { decodeBlock, supportedCid } from "../src/sync/ipfs";
import { ARAGON_APP_PROPOSAL_URL, type ProposalSources, aragonAppUrl, deriveActivities, deriveProposals } from "../src/sync/proposals";
import history from "./fixtures/aragon/history.json";
import ipfs from "./fixtures/ipfs/blocks.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";

const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";
const SBP_CID = "QmP2kZevGcX2NbFrSQUzybi7QPBD5hbJjxGu3R6NeYhe88";
const GCP_1_CID = "QmfT22eQJHTukxjrsK4cKmwhXiMsy1ijXKcbG1oLBpd8g3";
const ADMIN_1_CID = "QmPp5PmAiT81F5TXesJQzH5gCS29becUHHD2LAy5dqH7SJ";

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const timeOf = (block: number) => BLOCKS[String(block)]?.timestamp ?? 1_800_000_000 + block;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: timeOf(Number(log.blockNumber)) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

let nextLog = 0;
/** A synthetic event encoded with viem from the vendored ABI and decoded like a real log. */
function event(abi: readonly unknown[], eventName: string, args: Record<string, unknown>, address: string, at: { block?: number; tx?: number } = {}): TimedEvent {
	const block = at.block ?? LAST + 1;
	const abiEvent = (abi as AbiEvent[]).find((item) => item.type === "event" && item.name === eventName) as AbiEvent;
	const topics = encodeEventTopics({ abi: [abiEvent], eventName, args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const logIndex = nextLog++;
	const raw: RawLog = {
		address,
		topics,
		data: encodeAbiParameters(body, body.map((input) => args[input.name as string])),
		blockNumber: hex(block),
		blockHash: pad(hex(block)),
		transactionHash: pad(hex(at.tx ?? block * 10_000 + logIndex)),
		logIndex: hex(logIndex),
	};
	return decodeTimed([timed(raw)])[0] as TimedEvent;
}

const created = (plugin: string, id: bigint, at: { block?: number; tx?: number } = {}, cid = "QmTitleless000000000000000000000000000000000") =>
	event(
		tokenVotingAbi,
		"ProposalCreated",
		{ proposalId: id, creator: A, startDate: 1_800_000_000n, endDate: 1_801_209_600n, metadata: stringToHex(`ipfs://${cid}`), actions: [], allowFailureMap: 0n },
		plugin,
		at,
	);
const vote = (plugin: string, id: bigint, voter: string, option: number, at: { block?: number; tx?: number } = {}) =>
	event(tokenVotingAbi, "VoteCast", { proposalId: id, voter, voteOption: option, votingPower: 1000n }, plugin, at);

/** The real metadata files from the IPFS fixture, plus GCP's plugin metadata (not in the fixture). */
function fixtureMetadata(): Map<string, string> {
	const out = new Map<string, string>();
	for (const [cid, block] of Object.entries(ipfs.blocks as Record<string, string>)) {
		const content = decodeBlock(supportedCid(cid)!, Uint8Array.from(atob(block), (c) => c.charCodeAt(0)));
		if (content.status !== "file") throw new Error(`fixture block ${cid} is not a file`);
		out.set(cid, new TextDecoder().decode(content.bytes));
	}
	out.set(GCP_CID, JSON.stringify({ name: "General Circle", description: "", processKey: "GCP", links: [] }));
	return out;
}
const METADATA = fixtureMetadata();

const SOURCES: ProposalSources = {
	plugins: [
		{ address: GCP, slug: "GCP" },
		{ address: SBP, slug: "SBP" },
	],
	metadataCid,
	metadataObject: () => null,
};

describe("numbering", () => {
	it("numbers GCP proposals at blocks 10, 20, 30 as GCP-1..3, independently of SBP", () => {
		const events = [
			created(GCP, 300n, { block: 30 }),
			created(SBP, 900n, { block: 15 }),
			created(GCP, 100n, { block: 10 }),
			created(SBP, 800n, { block: 25 }),
			created(GCP, 200n, { block: 20 }),
		];
		const { proposals } = deriveProposals(events, SOURCES);
		expect(proposals.map((p) => [p.slug, p.proposal_id])).toEqual([
			["GCP-1", "100"],
			["SBP-1", "900"],
			["GCP-2", "200"],
			["SBP-2", "800"],
			["GCP-3", "300"],
		]);
	});

	it("numbers the real history: four ADMIN proposals and GCP-1", () => {
		const { proposals } = derive(HISTORY, METADATA);
		expect(proposals.map((p) => p.slug)).toEqual(["ADMIN-1", "ADMIN-2", "ADMIN-3", "GCP-1", "ADMIN-4"]);
		// While GCP's own metadata is pending, its prefix is the plugin address.
		const pending = new Map(METADATA);
		pending.delete(GCP_CID);
		expect(derive(HISTORY, pending).proposals.find((p) => p.plugin === GCP)!.slug).toBe(`${GCP}-1`);
	});

	it("keeps an archived proposal's slug out of the open rows and numbers later proposals of its prefix after it", () => {
		const events = [created(GCP, 100n, { block: 10 }), created(GCP, 200n, { block: 20 }), created(GCP, 300n, { block: 30 })];
		const archived = [{ plugin: GCP, proposal_id: "200", slug: "GCP-2" }];
		const { proposals } = deriveProposals(events, { ...SOURCES, archived });
		expect(proposals.map((p) => [p.slug, p.proposal_id])).toEqual([
			["GCP-1", "100"],
			["GCP-3", "300"],
		]);
		// An archived slug under an earlier prefix (here the plugin address) still counts in that prefix.
		const renamed = deriveProposals(events, { ...SOURCES, archived: [{ plugin: GCP, proposal_id: "100", slug: `${GCP}-1` }] });
		expect(renamed.proposals.map((p) => p.slug)).toEqual(["GCP-1", "GCP-2"]);
	});

	it("never gives an open proposal a slug an archived proposal holds, even one archived later in the sequence", () => {
		// GCP and SBP share a prefix. SBP's metadata was pending (address prefix)
		// while GCP's 100 and 300 were archived as GCP-1 and GCP-2; SBP's 200,
		// created between them, is still open when its prefix becomes GCP.
		const events = [created(GCP, 100n, { block: 10 }), created(SBP, 200n, { block: 20 }), created(GCP, 300n, { block: 30 }), created(SBP, 400n, { block: 40 })];
		const archived = [
			{ plugin: GCP, proposal_id: "100", slug: "GCP-1" },
			{ plugin: GCP, proposal_id: "300", slug: "GCP-2" },
		];
		const plugins: ProposalSources["plugins"] = [
			{ address: GCP, slug: "GCP" },
			{ address: SBP, slug: "GCP" },
		];
		const { proposals } = deriveProposals(events, { ...SOURCES, plugins, archived });
		expect(proposals.map((p) => [p.slug, p.proposal_id])).toEqual([
			["GCP-3", "200"],
			["GCP-4", "400"],
		]);
	});

	it("ignores a ProposalCreated from an address that is not a discovered plugin", () => {
		const { proposals } = deriveProposals([created(B, 1n, { block: 5 }), created(GCP, 1n, { block: 6 })], SOURCES);
		expect(proposals.map((p) => p.slug)).toEqual(["GCP-1"]);
	});

	it("gives GCP-1 the Aragon app URL", () => {
		expect(aragonAppUrl("GCP-1")).toBe("https://app.aragon.org/dao/ethereum-mainnet/sb.dao.eth/proposals/GCP-1");
		expect(ARAGON_APP_PROPOSAL_URL + "GCP-1").toBe(aragonAppUrl(derive(HISTORY, METADATA).proposals.find((p) => p.plugin === GCP)!.slug));
	});
});

describe("proposal rows", () => {
	it("builds GCP-1 from the real history and metadata", () => {
		const gcp1 = derive(HISTORY, METADATA).proposals.find((p) => p.slug === "GCP-1")!;
		expect(gcp1).toMatchObject({
			plugin: GCP,
			proposal_id: expect.stringMatching(/^18005928798377252356\d+$/),
			title: "Switch rather's GC signer addresses",
			summary: "Swap signer.agoraea.eth for rathermercurial.eth",
			description:
				"<p>Proposal to remove rathermercurial's secondary signer (signer.agoraea.eth) from the General Circle multisig, to be replaced with their primary signer (rathermercurial.eth)</p>",
			metadata_cid: GCP_1_CID,
			proposer: "0x042711077275b356e979f0a39f3be2c3adc2a0f7",
			executed_tx: null,
			status: "OPEN",
			tally: null,
			// removeAddresses and addAddresses: member changes (#13).
			proposal_type: "metagov/small-change",
			proposal_type_source: "derived",
		});
		expect(gcp1.created_tx).toMatch(/^0x51cfb993/);
		const creation = HISTORY.find((e) => e.name === "ProposalCreated" && e.address === GCP)!;
		expect(gcp1.created_log_index).toBe(creation.log_index);
		// The actions are decoded against the DAO: removeAddresses and addAddresses on the multisig.
		const actions = JSON.parse(gcp1.actions) as { function: string | null; contract: string | null }[];
		expect(actions.length).toBeGreaterThan(0);
		expect(actions.every((a) => a.contract === "multisig")).toBe(true);
	});

	it("leaves the outcome, tally and execution to the archive step: every rebuilt proposal is OPEN", () => {
		const { proposals } = derive(HISTORY, METADATA);
		const admin1 = proposals.find((p) => p.slug === "ADMIN-1")!;
		expect(admin1).toMatchObject({ title: "Update admins", description: null, metadata_cid: ADMIN_1_CID, status: "OPEN", executed_tx: null, tally: null });
		expect(proposals.every((p) => p.status === "OPEN" && p.executed_tx === null && p.tally === null)).toBe(true);
	});

	it("leaves title, summary and description null while the proposal's metadata is pending", () => {
		const gcp1 = derive(HISTORY, new Map([[GCP_CID, METADATA.get(GCP_CID)!]])).proposals.find((p) => p.slug === "GCP-1")!;
		expect(gcp1).toMatchObject({ title: null, summary: null, description: null, metadata_cid: GCP_1_CID });
	});
});

describe("activities", () => {
	it("attaches a creator's VoteCast logged before ProposalCreated in the same transaction", () => {
		const block = LAST + 100;
		const first = vote(SBP, 7n, A, 2, { block, tx: 42 });
		const proposal = created(SBP, 7n, { block, tx: 42 });
		expect(first.log_index).toBeLessThan(proposal.log_index);
		expect(first.tx).toBe(proposal.tx);
		const events = [...HISTORY, first, proposal];
		const sbp = derive(events, METADATA).proposals.find((p) => p.plugin === SBP)!;
		expect(sbp.slug).toBe("SBP-1");
		const mine = deriveActivities(events, [sbp]);
		expect(mine.map((a) => [a.kind, a.member, a.option, a.weight, a.current, a.log_index])).toEqual([
			["vote", A, "2", "1000", 1, first.log_index],
			["created", A, null, null, null, proposal.log_index],
		]);
	});

	it("keeps both votes of a voter who votes twice, and only the later is current", () => {
		const proposal = created(SBP, 8n, { block: LAST + 200 });
		const yes = vote(SBP, 8n, B, 2, { block: LAST + 201 });
		const other = vote(SBP, 8n, A, 3, { block: LAST + 202 });
		const no = vote(SBP, 8n, B, 3, { block: LAST + 203 });
		const activities = deriveActivities([...HISTORY, no, other, proposal, yes], [{ plugin: SBP, proposal_id: "8" }]);
		const votes = activities.filter((a) => a.kind === "vote" && a.member === B);
		expect(votes.map((a) => [a.option, a.current, a.block])).toEqual([
			["2", 0, LAST + 201],
			["3", 1, LAST + 203],
		]);
		expect(activities.find((a) => a.kind === "vote" && a.member === A)!.current).toBe(1);
	});

	it("records the real creations, approvals and executions, each with its log's time, tx and log index", () => {
		const extra = [created(SBP, 9n, { block: LAST + 300 }), vote(SBP, 9n, A, 2, { block: LAST + 301 })];
		const events = [...HISTORY, ...extra];
		const activities = deriveActivities(events, derive(events, METADATA).proposals);
		const byPosition = new Map(events.map((e) => [`${e.block}:${e.log_index}`, e]));
		expect(activities.length).toBe(5 + 4 + 2 + 2);
		for (const activity of activities) {
			const source = byPosition.get(`${activity.block}:${activity.log_index}`)!;
			expect(source).toBeDefined();
			expect(activity.time).toBe(source.time);
			expect(activity.tx).toBe(source.tx);
			expect(activity.tx).toMatch(/^0x[0-9a-f]{64}$/);
			expect(Number.isInteger(activity.log_index)).toBe(true);
		}
		const id = (slug: string) => derive(events, METADATA).proposals.find((p) => p.slug === slug)!;
		const of = (slug: string) => activities.filter((a) => a.plugin === id(slug).plugin && a.proposal_id === id(slug).proposal_id);
		const gcp = of("GCP-1");
		expect(gcp.map((a) => [a.kind, a.member, a.current, a.time])).toEqual([
			["created", "0x042711077275b356e979f0a39f3be2c3adc2a0f7", null, timeOf(26_530_481)],
			["approval", "0x042711077275b356e979f0a39f3be2c3adc2a0f7", 1, timeOf(26_530_502)],
			["approval", "0x6c7c3806b3cae601b1d99c017e4592753ba8d41e", 1, timeOf(26_538_157)],
		]);
		expect(of("ADMIN-1").map((a) => [a.kind, a.member])).toEqual([
			["created", "0x042711077275b356e979f0a39f3be2c3adc2a0f7"],
			["executed", null],
		]);
	});

	it("only gives activities of the proposals asked for", () => {
		const stray = event(multisigAbi, "Approved", { proposalId: 12345n, approver: A }, GCP);
		const events = [...HISTORY, stray];
		const activities = deriveActivities(events, derive(events, METADATA).proposals);
		expect(activities.find((a) => a.log_index === stray.log_index && a.block === stray.block)).toBeUndefined();
	});
});

describe("rebuild", () => {
	const write = async (events: TimedEvent[], metadata: [string, string][]) => {
		await env.DB.batch(["events", "metadata", "proposals", "activities"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
		await env.DB.batch([
			...events.map((e) =>
				env.DB.prepare("INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
					e.block,
					e.time,
					e.log_index,
					e.tx,
					e.address,
					e.name,
					e.args,
					e.topics,
					e.data,
				),
			),
			...metadata.map(([cid, json]) => env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, json, 1_800_000_000)),
		]);
	};
	const snapshot = async () => {
		const [proposals, activities, metadata] = await Promise.all([
			env.DB.prepare("SELECT * FROM proposals ORDER BY plugin, proposal_id").all(),
			env.DB.prepare("SELECT * FROM activities ORDER BY block, log_index").all(),
			env.DB.prepare("SELECT * FROM metadata ORDER BY cid").all(),
		]);
		return { proposals: proposals.results, activities: activities.results, metadata: metadata.results };
	};

	it("stores only sanitized HTML in proposals.description, while metadata keeps the original", async () => {
		const original = JSON.stringify({
			title: "Switch",
			summary: "Swap",
			description: '<p>Hello</p><script>alert("x")</script><img src="https://evil.example/x.png" onerror="alert(1)">',
			resources: [],
		});
		await write(HISTORY, [
			[GCP_CID, METADATA.get(GCP_CID)!],
			[GCP_1_CID, original],
		]);
		await rebuild(env.DB);
		const after = await snapshot();
		const gcp1 = after.proposals.find((p) => p.slug === "GCP-1")!;
		expect(gcp1.description).toBe("<p>Hello</p>");
		expect(String(gcp1.description)).not.toContain("<script");
		expect(after.metadata.find((m) => m.cid === GCP_1_CID)!.json).toBe(original);
	});

	it("replaces only open proposals: archived rows and activities are left exactly as they are", async () => {
		await write(HISTORY, [...METADATA]);
		const gcp1 = derive(HISTORY, METADATA).proposals.find((p) => p.slug === "GCP-1")!;
		// An archived GCP-1 with a final record that differs from what the rebuild would write.
		await env.DB.batch([
			env.DB.prepare("INSERT INTO proposals (plugin, proposal_id, slug, status, title, tally, created_tx, created_log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(
				GCP,
				gcp1.proposal_id,
				"GCP-1",
				"EXPIRED",
				"Frozen title",
				JSON.stringify({ approvals: "2", minApprovals: "3" }),
				gcp1.created_tx,
				gcp1.created_log_index,
			),
			env.DB.prepare("INSERT INTO activities (kind, plugin, proposal_id, member, current, block, time, tx, log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
				"approval",
				GCP,
				gcp1.proposal_id,
				A,
				1,
				1,
				1,
				gcp1.created_tx,
				0,
			),
		]);
		const before = await snapshot();
		await rebuild(env.DB);
		await rebuild(env.DB);
		const after = await snapshot();
		expect(after.activities).toEqual(before.activities);
		expect(after.proposals.find((p) => p.slug === "GCP-1")).toEqual(before.proposals.find((p) => p.slug === "GCP-1"));
		expect(after.proposals.filter((p) => p.status === "OPEN").map((p) => p.slug).sort()).toEqual(["ADMIN-1", "ADMIN-2", "ADMIN-3", "ADMIN-4"]);
	});

	it("produces identical open proposals when rebuilt twice from the same events, and writes no activities", async () => {
		const extra = [vote(SBP, 5n, A, 2, { block: LAST + 400, tx: 7 }), created(SBP, 5n, { block: LAST + 400, tx: 7 }), vote(SBP, 5n, A, 3, { block: LAST + 401 })];
		await write([...HISTORY, ...extra].reverse(), [...METADATA]);
		await rebuild(env.DB);
		const first = await snapshot();
		expect(first.proposals.length).toBe(6);
		expect(first.activities).toEqual([]);
		await rebuild(env.DB);
		expect(await snapshot()).toEqual(first);
		// The DAO address never holds proposals.
		expect(first.proposals.some((p) => p.plugin === DAO_ADDRESS)).toBe(false);
		expect(first.proposals.map((p) => p.slug).sort()).toEqual(["ADMIN-1", "ADMIN-2", "ADMIN-3", "ADMIN-4", "GCP-1", "SBP-1"]);
	});
});
