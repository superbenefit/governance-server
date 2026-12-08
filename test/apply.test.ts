import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics, stringToHex } from "viem";
import { describe, expect, it } from "vitest";
import { daoAbi, governanceErc20Abi, multisigAbi } from "../abi";
import {
	ADMIN_SLUG,
	EXECUTE_PROPOSAL_PERMISSION_ID,
	type MemberRow,
	derive,
	deriveDao,
	metadataCid,
	rebuild,
} from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { decodeTimed, type TimedEvent } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const CELL = "0xebfe24114b17c662181447ae7176063c09148bf7";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const SPRB = "0x55f4a38deb10823ebcd01433df4ed037733c2268";
const ZERO = "0x0000000000000000000000000000000000000000";
const ALLOW_FLAG = "0x0000000000000000000000000000000000000002";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const D = "0x00000000000000000000000000000000000000d4";

const DAO_CID = "QmQHaPGJApqCoh4DjB71mtNBSJnTiwbMgFC99i7d1jbpQr";
const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;

const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 1_800_000_000 + Number(log.blockNumber) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

let nextLog = 0;
/** A synthetic event of `eventName` from `abi`, encoded with viem and decoded like a real log, after the fixture's last block. */
function event(abi: readonly unknown[], eventName: string, args: Record<string, unknown>, address: string, block = LAST + 1): TimedEvent {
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
		transactionHash: pad(hex(block * 10_000 + logIndex)),
		logIndex: hex(logIndex),
	};
	const [decoded] = decodeTimed([timed(raw)]);
	return decoded as TimedEvent;
}

const NONE = new Map<string, string>();
const membersOf = (rows: MemberRow[], plugin: string) => rows.filter((m) => m.plugin === plugin);
const addressesOf = (rows: MemberRow[], plugin: string) => membersOf(rows, plugin).map((m) => m.address);

describe("metadataCid", () => {
	it("reads the CID from MetadataSet's ipfs:// bytes", () => {
		expect(metadataCid(stringToHex(`ipfs://${DAO_CID}`))).toBe(DAO_CID);
		expect(metadataCid(stringToHex(DAO_CID))).toBe(DAO_CID);
	});

	it("is null for empty, non-UTF-8 or non-CID bytes", () => {
		expect(metadataCid("0x")).toBeNull();
		expect(metadataCid("0xff")).toBeNull();
		expect(metadataCid(stringToHex("ipfs://Qm/../x"))).toBeNull();
	});
});

describe("dao", () => {
	it("takes dao_uri from NewURI, and a later NewURI replaces it", () => {
		const first = event(daoAbi, "NewURI", { daoURI: "https://one.example/dao" }, DAO_ADDRESS);
		const second = event(daoAbi, "NewURI", { daoURI: "https://two.example/dao" }, DAO_ADDRESS);
		expect(deriveDao([...HISTORY, first], NONE).dao_uri).toBe("https://one.example/dao");
		expect(deriveDao([...HISTORY, first, second], NONE).dao_uri).toBe("https://two.example/dao");
		// The DAO's real NewURI at creation set it empty; a NewURI from another contract is ignored.
		expect(deriveDao(HISTORY, NONE).dao_uri).toBe("");
		expect(deriveDao([...HISTORY, event(daoAbi, "NewURI", { daoURI: "x" }, GCP)], NONE).dao_uri).toBe("");
	});

	it("fills name and description from the latest MetadataSet when its CID is in metadata", () => {
		const metadata = new Map([[DAO_CID, JSON.stringify({ name: "SuperBenefit", description: "A purpose-aligned network", links: [] })]]);
		expect(deriveDao(HISTORY, metadata)).toEqual({ name: "SuperBenefit", description: "A purpose-aligned network", metadata_cid: DAO_CID, dao_uri: "" });
		// Pending metadata: the CID is known, the identity is not yet.
		expect(deriveDao(HISTORY, NONE)).toMatchObject({ name: null, description: null, metadata_cid: DAO_CID });
		// A later MetadataSet moves to its CID.
		const later = "QmP2kZevGcX2NbFrSQUzybi7QPBD5hbJjxGu3R6NeYhe88";
		const moved = event(daoAbi, "MetadataSet", { metadata: stringToHex(`ipfs://${later}`) }, DAO_ADDRESS);
		expect(deriveDao([...HISTORY, moved], new Map([...metadata, [later, JSON.stringify({ name: "SB", description: "New" })]]))).toMatchObject({
			name: "SB",
			description: "New",
			metadata_cid: later,
		});
	});
});

describe("plugins", () => {
	it("lists the four plugins with kind, build, support, blocks and helpers", () => {
		const { plugins } = derive(HISTORY, NONE);
		expect(plugins.map((p) => [p.address, p.kind, p.build, p.supported, p.installed_block, p.uninstalled_block])).toEqual([
			[ADMIN, "admin", "1.2", 1, 26_329_757, null],
			[GCP, "multisig", "1.3", 1, 26_330_065, null],
			[CELL, "multisig", "1.3", 1, 26_438_012, null],
			[SBP, "tokenVoting", "1.5", 1, 26_530_794, null],
		]);
		expect(JSON.parse(plugins[3]!.helpers)).toEqual(["0x9a89fdc585cba59c27a6c33191daf3288c6670ad", SPRB]);
	});

	it("keeps the later of two MultisigSettingsUpdated in settings; the Admin plugin's slug is ADMIN", () => {
		const update = event(multisigAbi, "MultisigSettingsUpdated", { onlyListed: false, minApprovals: 4 }, GCP);
		const { plugins } = derive([...HISTORY, update], NONE);
		const gcp = plugins.find((p) => p.address === GCP)!;
		expect(JSON.parse(gcp.settings!)).toEqual({
			onlyListed: false,
			minApprovals: "4",
			targetConfig: { target: DAO_ADDRESS, operation: "0" },
		});
		expect(JSON.parse(derive(HISTORY, NONE).plugins.find((p) => p.address === GCP)!.settings!)).toMatchObject({ onlyListed: true, minApprovals: "3" });
		expect(plugins.find((p) => p.address === ADMIN)).toMatchObject({ slug: ADMIN_SLUG, name: null, metadata_cid: null });
		expect(ADMIN_SLUG).toBe("ADMIN");
	});

	it("merges TokenVoting's settings events", () => {
		const sbp = derive(HISTORY, NONE).plugins.find((p) => p.address === SBP)!;
		expect(JSON.parse(sbp.settings!)).toEqual({
			votingMode: "2",
			supportThreshold: "500000",
			minParticipation: "100000",
			minDuration: "1209600",
			minProposerVotingPower: "10000000000000000000000",
			minApprovals: "0",
			targetConfig: { target: DAO_ADDRESS, operation: "0" },
		});
	});

	it("takes slug and name from the plugin's metadata, and leaves them null while it is pending", () => {
		const pending = derive(HISTORY, NONE).plugins.find((p) => p.address === GCP)!;
		expect(pending).toMatchObject({ slug: null, name: null, metadata_cid: GCP_CID });
		const metadata = new Map([[GCP_CID, JSON.stringify({ name: "General Circle", description: "", processKey: "GCP", links: [] })]]);
		expect(derive(HISTORY, metadata).plugins.find((p) => p.address === GCP)).toMatchObject({ slug: "GCP", name: "General Circle", metadata_cid: GCP_CID });
	});
});

describe("members", () => {
	it("derives the DAO's admins, signers and 57 token holders from its history", () => {
		const { members } = derive(HISTORY, NONE);
		expect(addressesOf(members, ADMIN)).toEqual(["0x042711077275b356e979f0a39f3be2c3adc2a0f7", "0x6c7c3806b3cae601b1d99c017e4592753ba8d41e"]);
		expect(addressesOf(members, GCP).length).toBe(6);
		expect(addressesOf(members, CELL)).toEqual(["0x92bdfd6e5471143b0fd315681939c9e79f7ce2f4", "0xca363a9dc7a2b39f985524bee7689d27929a8d41"]);
		const holders = membersOf(members, SBP);
		expect(holders.length).toBe(57);
		expect(holders.reduce((sum, m) => sum + BigInt(m.balance!), 0n)).toBe(518_039_540_000_000_000_000_000n);
		// Everyone self-delegated at mint, so votes equal balance.
		for (const m of holders) expect(m).toMatchObject({ role: "holder", weight: m.balance, delegate: m.address });
		expect(new Set(members.map((m) => m.role))).toEqual(new Set(["admin", "signer", "holder"]));
	});

	it("MembersAdded [a,b,c] then MembersRemoved [b] leaves {a, c}, with a's since from the MembersAdded log", () => {
		const added = event(multisigAbi, "MembersAdded", { members: [A, B, C] }, CELL);
		const removed = event(multisigAbi, "MembersRemoved", { members: [B] }, CELL);
		const { members } = derive([...HISTORY, added, removed], NONE);
		const cell = membersOf(members, CELL);
		expect(cell.map((m) => m.address)).toEqual([A, C, "0x92bdfd6e5471143b0fd315681939c9e79f7ce2f4", "0xca363a9dc7a2b39f985524bee7689d27929a8d41"]);
		expect(cell.find((m) => m.address === A)).toMatchObject({ role: "signer", since_tx: added.tx, since_log_index: added.log_index, weight: null, balance: null, delegate: null });
		// A signer removed and added again dates from the second MembersAdded.
		const again = event(multisigAbi, "MembersAdded", { members: [B] }, CELL);
		const back = membersOf(derive([...HISTORY, added, removed, again], NONE).members, CELL).find((m) => m.address === B);
		expect(back).toMatchObject({ since_tx: again.tx, since_log_index: again.log_index });
	});

	it("Granted then Revoked of EXECUTE_PROPOSAL on the Admin plugin leaves the address out of admins", () => {
		const permission = { permissionId: EXECUTE_PROPOSAL_PERMISSION_ID, here: DAO_ADDRESS, where: ADMIN, who: A };
		const granted = event(daoAbi, "Granted", { ...permission, condition: ALLOW_FLAG }, DAO_ADDRESS);
		const revoked = event(daoAbi, "Revoked", permission, DAO_ADDRESS);
		const withGrant = membersOf(derive([...HISTORY, granted], NONE).members, ADMIN);
		expect(withGrant.find((m) => m.address === A)).toMatchObject({ role: "admin", since_tx: granted.tx, since_log_index: granted.log_index });
		expect(addressesOf(derive([...HISTORY, granted, revoked], NONE).members, ADMIN)).not.toContain(A);
		// Another permission, or the same one on another plugin, does not make an admin.
		const other = event(daoAbi, "Granted", { ...permission, permissionId: pad("0x01"), condition: ALLOW_FLAG }, DAO_ADDRESS);
		const elsewhere = event(daoAbi, "Granted", { ...permission, where: GCP, condition: ALLOW_FLAG }, DAO_ADDRESS);
		expect(addressesOf(derive([...HISTORY, other, elsewhere], NONE).members, ADMIN)).not.toContain(A);
	});

	it("gives a holder who delegates elsewhere their own weight, their balance and the other delegate", () => {
		const mint = event(governanceErc20Abi, "Transfer", { from: ZERO, to: A, value: 100n }, SPRB);
		const self = event(governanceErc20Abi, "DelegateChanged", { delegator: A, fromDelegate: ZERO, toDelegate: A }, SPRB);
		const votes = event(governanceErc20Abi, "DelegateVotesChanged", { delegate: A, previousBalance: 0n, newBalance: 100n }, SPRB);
		const away = event(governanceErc20Abi, "DelegateChanged", { delegator: A, fromDelegate: A, toDelegate: D }, SPRB);
		const down = event(governanceErc20Abi, "DelegateVotesChanged", { delegate: A, previousBalance: 100n, newBalance: 0n }, SPRB);
		const up = event(governanceErc20Abi, "DelegateVotesChanged", { delegate: D, previousBalance: 0n, newBalance: 100n }, SPRB);
		const holders = membersOf(derive([...HISTORY, mint, self, votes, away, down, up], NONE).members, SBP);
		expect(holders.find((m) => m.address === A)).toEqual({
			plugin: SBP,
			address: A,
			role: "holder",
			weight: "0",
			balance: "100",
			delegate: D,
			since_tx: mint.tx,
			since_log_index: mint.log_index,
		});
		// The delegate holds votes but no tokens, so it is a member too, from its votes.
		expect(holders.find((m) => m.address === D)).toMatchObject({ weight: "100", balance: "0", delegate: null, since_tx: up.tx });
		expect(holders.length).toBe(59);
	});

	it("leaves out an address whose balance and votes are both zero", () => {
		const real = derive(HISTORY, NONE).members.find((m) => m.plugin === SBP)!;
		const holder = real.address;
		const amount = BigInt(real.balance!);
		const out = event(governanceErc20Abi, "Transfer", { from: holder, to: B, value: amount }, SPRB);
		const votes = event(governanceErc20Abi, "DelegateVotesChanged", { delegate: holder, previousBalance: amount, newBalance: 0n }, SPRB);
		const inAndOut = [
			event(governanceErc20Abi, "Transfer", { from: ZERO, to: C, value: 5n }, SPRB),
			event(governanceErc20Abi, "Transfer", { from: C, to: ZERO, value: 5n }, SPRB),
		];
		const holders = membersOf(derive([...HISTORY, out, votes, ...inAndOut], NONE).members, SBP);
		expect(holders.map((m) => m.address)).not.toContain(holder);
		expect(holders.map((m) => m.address)).not.toContain(C);
		expect(holders.map((m) => m.address)).not.toContain(ZERO);
		// B received the tokens but has no votes (it never delegated): still a member, by balance.
		expect(holders.find((m) => m.address === B)).toMatchObject({ balance: amount.toString(), weight: "0", since_tx: out.tx });
	});
});

describe("rebuild", () => {
	const write = async (events: TimedEvent[], metadata: [string, string][]) => {
		await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM metadata")]);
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
		const [dao, plugins, members] = await Promise.all([
			env.DB.prepare("SELECT * FROM dao").all(),
			env.DB.prepare("SELECT * FROM plugins ORDER BY address").all(),
			env.DB.prepare("SELECT * FROM members ORDER BY plugin, address").all(),
		]);
		return { dao: dao.results, plugins: plugins.results, members: members.results };
	};

	it("replaces dao, plugins and members from the stored events and metadata, identically each time", async () => {
		// Insert in reverse to show the order of storage does not matter.
		await write([...HISTORY].reverse(), [[DAO_CID, JSON.stringify({ name: "SuperBenefit", description: "A purpose-aligned network" })]]);
		await rebuild(env.DB);
		const first = await snapshot();
		expect(first.dao).toEqual([{ name: "SuperBenefit", description: "A purpose-aligned network", metadata_cid: DAO_CID, dao_uri: "" }]);
		expect(first.plugins.length).toBe(4);
		expect(first.members.length).toBe(2 + 6 + 2 + 57);
		expect(first.plugins.find((p) => p.address === ADMIN)).toMatchObject({ slug: "ADMIN", kind: "admin", build: "1.2", supported: 1 });

		await rebuild(env.DB);
		expect(await snapshot()).toEqual(first);
		// Same input in another order gives the same output.
		await write(HISTORY, [[DAO_CID, JSON.stringify({ name: "SuperBenefit", description: "A purpose-aligned network" })]]);
		await rebuild(env.DB);
		expect(await snapshot()).toEqual(first);
	});

	it("drops rows that the events no longer support", async () => {
		await write(HISTORY, []);
		await rebuild(env.DB);
		await write(HISTORY.filter((e) => e.block < 26_438_009), []);
		await rebuild(env.DB);
		const after = await snapshot();
		expect(after.plugins.map((p) => p.address)).toEqual([GCP, ADMIN].sort());
		expect(after.members.every((m) => m.plugin === ADMIN || m.plugin === GCP)).toBe(true);
		expect(after.dao).toEqual([{ name: null, description: null, metadata_cid: DAO_CID, dao_uri: "" }]);
	});
});
