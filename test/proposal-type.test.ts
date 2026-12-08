import { env } from "cloudflare:workers";
import { type Hex, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, stringToHex, toBytes } from "viem";
import { describe, expect, it } from "vitest";
import { daoAbi, executeSelectorConditionAbi, governanceErc20Abi, multisigAbi, tokenVotingAbi } from "../abi";
import { type DecodedAction, type RawAction, actionTargets, decodeActions } from "../src/sync/actions";
import { EXECUTE_PROPOSAL_PERMISSION_ID, derive, loadInvalidTypes, loadUntyped, metadataCid, rebuild } from "../src/sync/apply";
import { type TimedEvent, decodeTimed } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { PROPOSAL_TYPES, declaredType, derivedType, resolveProposalType } from "../src/sync/proposal-type";
import { deriveProposals } from "../src/sync/proposals";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 1_800_000_000 });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

const DAO = "0x652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const TOKEN = "0x55f4a38deb10823ebcd01433df4ed037733c2268";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const A = "0x00000000000000000000000000000000000000a1";
const GCP_CID = "QmQgmymRrnSpcwFriVMY9aXhpQkq5tYGzoHeV9REz5hE6K";

const targets = actionTargets([
	[ADMIN, "admin"],
	[GCP, "multisig"],
	[SBP, "tokenVoting"],
	[TOKEN, "token"],
	[CONDITION, "condition"],
]);
const ADMINS = [ADMIN];

const call = (to: string, abi: readonly unknown[], functionName: string, args: readonly unknown[], value = "0"): RawAction => ({
	to,
	value,
	data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
const decode = (...actions: RawAction[]) => decodeActions(actions, targets);
const typeOf = (...actions: RawAction[]) => derivedType(decode(...actions), ADMINS);

const grant = (where: string, who: string, permission: Hex) => call(DAO, daoAbi, "grant", [where, who, permission]);
const revoke = (where: string, who: string, permission: Hex) => call(DAO, daoAbi, "revoke", [where, who, permission]);
const mint = call(TOKEN, governanceErc20Abi, "mint", [A, 10n ** 18n]);
const setMetadata = call(DAO, daoAbi, "setMetadata", [stringToHex("ipfs://QmNew")]);
const setDaoURI = call(DAO, daoAbi, "setDaoURI", ["https://governance-server.superbenefit.dev/v1/dao"]);
const ROOT = keccak256(toBytes("ROOT_PERMISSION"));

/** The real ADMIN-2 actions: grant ROOT to the PSP, applyInstallation (GCP), revoke. */
const realInstall = (): DecodedAction[] => JSON.parse(derive(HISTORY, new Map()).proposals.find((p) => p.slug === "ADMIN-2")!.actions) as DecodedAction[];

describe("declared type", () => {
	it("lists DAOIP-4's 13 types", () => {
		expect(PROPOSAL_TYPES).toHaveLength(13);
		expect(new Set(PROPOSAL_TYPES).size).toBe(13);
	});

	it("reads `proposal TYPE: treasury/grant` in the middle of a description, in any case", () => {
		const description = "## Summary\nWe ask for funds.\nproposal TYPE: treasury/grant\nMore text follows.";
		expect(declaredType(description)).toEqual({ type: "treasury/grant", invalid: [] });
		expect(resolveProposalType({ description, actions: decode(setMetadata), admin: false, admins: ADMINS })).toEqual({
			type: "treasury/grant",
			source: "declared",
			invalid: [],
		});
		expect(declaredType("PROPOSAL TYPE: TREASURY/GRANT").type).toBe("treasury/grant");
	});

	it("finds a declaration inside markup the sanitizer removes, because the raw text is read", () => {
		expect(declaredType("<p>Fund the cell.</p><!-- Proposal type: treasury/budget -->").type).toBe("treasury/budget");
		expect(declaredType('<script>/* Proposal type: metagov/spinout */</script>').type).toBe("metagov/spinout");
	});

	it("reads a declaration wrapped in HTML or Markdown emphasis", () => {
		expect(declaredType("<p><strong>Proposal type:</strong>&nbsp;protocol/other</p>").type).toBe("protocol/other");
		expect(declaredType("**Proposal type:** metagov/merger").type).toBe("metagov/merger");
	});

	it("keeps the first declaration", () => {
		expect(declaredType("Proposal type: treasury/grant\n...\nProposal type: metagov/other")).toEqual({ type: "treasury/grant", invalid: [] });
	});

	it("does not read an `Other types:` line as a declaration", () => {
		const template = "Proposal type: metagov/small-change\nOther types: metagov/major-change, metagov/delegate-governance, metagov/other";
		expect(declaredType(template)).toEqual({ type: "metagov/small-change", invalid: [] });
		expect(declaredType("Other types: treasury/budget, treasury/investment")).toEqual({ type: null, invalid: [] });
	});

	it("ignores `Proposal type: treasury/foo`, records it as invalid, and applies the derived type", () => {
		expect(declaredType("Proposal type: treasury/foo")).toEqual({ type: null, invalid: ["treasury/foo"] });
		expect(resolveProposalType({ description: "Proposal type: treasury/foo", actions: decode(setMetadata), admin: false, admins: ADMINS })).toEqual({
			type: "metagov/small-change",
			source: "derived",
			invalid: ["treasury/foo"],
		});
		// An invalid declaration does not block a later valid one.
		expect(declaredType("Proposal type: treasury/foo\nProposal type: treasury/grant")).toEqual({ type: "treasury/grant", invalid: ["treasury/foo"] });
	});
});

describe("derived type", () => {
	it("gives a plugin install metagov/major-change, also with a mint (first rule wins)", () => {
		const install = realInstall();
		expect(install.map((a) => a.function)).toEqual(["grant", "applyInstallation", "revoke"]);
		expect(derivedType(install, ADMINS)).toBe("metagov/major-change");
		expect(derivedType([...install, ...decode(mint)], ADMINS)).toBe("metagov/major-change");
		expect(derivedType([...decode(mint), ...install.filter((a) => a.function === "applyInstallation")], ADMINS)).toBe("metagov/major-change");
	});

	it("gives a grant of the Admin plugin's EXECUTE_PROPOSAL alone metagov/small-change, and any other grant metagov/major-change", () => {
		expect(typeOf(grant(ADMIN, A, EXECUTE_PROPOSAL_PERMISSION_ID))).toBe("metagov/small-change");
		expect(typeOf(revoke(ADMIN, A, EXECUTE_PROPOSAL_PERMISSION_ID))).toBe("metagov/small-change");
		expect(typeOf(grant(DAO, A, ROOT))).toBe("metagov/major-change");
		expect(typeOf(grant(GCP, A, EXECUTE_PROPOSAL_PERMISSION_ID))).toBe("metagov/major-change");
		expect(typeOf(grant(ADMIN, A, ROOT))).toBe("metagov/major-change");
		expect(typeOf(revoke(DAO, A, ROOT))).toBe("metagov/major-change");
		expect(typeOf(grant(ADMIN, A, EXECUTE_PROPOSAL_PERMISSION_ID), grant(DAO, A, ROOT))).toBe("metagov/major-change");
	});

	it("gives an upgrade or a condition change metagov/major-change", () => {
		expect(typeOf(call(DAO, daoAbi, "upgradeTo", [A]))).toBe("metagov/major-change");
		expect(typeOf(call(GCP, multisigAbi, "upgradeTo", [A]))).toBe("metagov/major-change");
		expect(typeOf(call(CONDITION, executeSelectorConditionAbi, "allowSelectors", [{ where: DAO, selectors: ["0xee57e36f"] }]))).toBe(
			"metagov/major-change",
		);
		expect(typeOf(call(CONDITION, executeSelectorConditionAbi, "disallowNativeTransfers", [DAO]))).toBe("metagov/major-change");
	});

	it("gives setMetadata and setDaoURI metagov/small-change", () => {
		expect(typeOf(setMetadata)).toBe("metagov/small-change");
		expect(typeOf(setDaoURI)).toBe("metagov/small-change");
		expect(typeOf(call(GCP, multisigAbi, "setMetadata", [stringToHex("ipfs://QmNew")]))).toBe("metagov/small-change");
	});

	it("gives member changes and settings metagov/small-change, ahead of a mint", () => {
		expect(typeOf(call(GCP, multisigAbi, "addAddresses", [[A]]))).toBe("metagov/small-change");
		expect(typeOf(call(GCP, multisigAbi, "updateMultisigSettings", [{ onlyListed: true, minApprovals: 2 }]))).toBe("metagov/small-change");
		expect(typeOf(call(SBP, tokenVotingAbi, "updateMinApprovals", [1n]))).toBe("metagov/small-change");
		expect(typeOf(mint, setMetadata)).toBe("metagov/small-change");
	});

	it("gives a mint, an ERC-20 transfer, or a call with non-zero value treasury/other", () => {
		expect(typeOf(mint)).toBe("treasury/other");
		expect(typeOf(call(USDC, governanceErc20Abi, "transfer", [A, 1_000_000n]))).toBe("treasury/other");
		expect(typeOf(call(TOKEN, governanceErc20Abi, "transfer", [A, 1n]))).toBe("treasury/other");
		expect(typeOf({ to: A, value: "1000000000000000", data: "0x" })).toBe("treasury/other");
		expect(typeOf({ to: USDC, value: "1", data: "0xdeadbeef" })).toBe("treasury/other");
	});

	it("gives no type to no actions or to unknown calls", () => {
		expect(derivedType([], ADMINS)).toBeNull();
		expect(typeOf({ to: USDC, value: "0", data: "0xdeadbeef" })).toBeNull();
		// A setMetadata selector on an unknown target is raw, so not named.
		expect(typeOf({ ...setMetadata, to: USDC })).toBeNull();
	});
});

let nextLog = 0;
/** A ProposalCreated encoded from the vendored ABI and decoded like a real log. */
function created(plugin: string, id: bigint, cid: string, actions: RawAction[] = []): TimedEvent {
	const abiEvent = tokenVotingAbi.find((item) => item.type === "event" && item.name === "ProposalCreated")!;
	const args = {
		proposalId: id,
		creator: A,
		startDate: 1_800_000_000n,
		endDate: 1_801_209_600n,
		metadata: stringToHex(`ipfs://${cid}`),
		actions: actions.map((a) => ({ to: a.to, value: BigInt(a.value), data: a.data })),
		allowFailureMap: 0n,
	};
	const topics = encodeEventTopics({ abi: [abiEvent], eventName: "ProposalCreated", args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const block = history.toBlock + 1 + nextLog;
	const logIndex = nextLog++;
	const raw: RawLog = {
		address: plugin,
		topics,
		data: encodeAbiParameters(body, body.map((input) => (args as Record<string, unknown>)[input.name as string]) as never),
		blockNumber: `0x${block.toString(16)}`,
		blockHash: `0x${block.toString(16).padStart(64, "0")}`,
		transactionHash: `0x${(block * 100 + logIndex).toString(16).padStart(64, "0")}`,
		logIndex: `0x${logIndex.toString(16)}`,
	};
	return decodeTimed([timed(raw)])[0] as TimedEvent;
}

describe("proposal rows", () => {
	const metadata = (description?: string) => JSON.stringify({ title: "T", summary: "S", ...(description === undefined ? {} : { description }) });

	it("types the real history: ADMIN installs are major, ADMIN-1 and GCP-1 are small, all derived", () => {
		const { proposals, untyped, invalidTypes } = derive(HISTORY, new Map([[GCP_CID, JSON.stringify({ processKey: "GCP" })]]));
		expect(proposals.map((p) => [p.slug, p.proposal_type, p.proposal_type_source])).toEqual([
			["ADMIN-1", "metagov/small-change", "derived"],
			["ADMIN-2", "metagov/major-change", "derived"],
			["ADMIN-3", "metagov/major-change", "derived"],
			["GCP-1", "metagov/small-change", "derived"],
			["ADMIN-4", "metagov/major-change", "derived"],
		]);
		expect(untyped).toEqual([]);
		expect(invalidTypes).toEqual([]);
	});

	it("reads the declaration from the raw description, even where the sanitizer strips it", () => {
		const cid = "QmDeclared0000000000000000000000000000000000";
		const event = created(SBP, 1n, cid, [setMetadata]);
		const raw = "<p>Fund the cell</p><!-- Proposal type: treasury/grant -->";
		const { proposals } = derive([...HISTORY, event], new Map([[cid, metadata(raw)]]));
		const row = proposals.find((p) => p.plugin === SBP)!;
		expect(row).toMatchObject({ proposal_type: "treasury/grant", proposal_type_source: "declared", description: "<p>Fund the cell</p>" });
	});

	it("reports an invalid declaration and falls back to the derived type", () => {
		const cid = "QmInvalid00000000000000000000000000000000000";
		const event = created(SBP, 2n, cid, [mint]);
		const { proposals, invalidTypes, untyped } = derive([...HISTORY, event], new Map([[cid, metadata("Proposal type: treasury/foo")]]));
		const row = proposals.find((p) => p.plugin === SBP)!;
		expect(row).toMatchObject({ proposal_type: "treasury/other", proposal_type_source: "derived" });
		expect(invalidTypes).toEqual([{ slug: row.slug, plugin: SBP, proposal_id: "2", value: "treasury/foo" }]);
		expect(untyped).toEqual([]);
	});

	it("leaves a proposal with no actions and no declaration untyped; an Admin one keeps source derived", () => {
		const cid = "QmUntyped00000000000000000000000000000000000";
		const plain = created(SBP, 3n, cid);
		const admin = created(ADMIN, 99n, cid);
		const result = deriveProposals([plain, admin], {
			plugins: [
				{ address: ADMIN, slug: "ADMIN", kind: "admin" },
				{ address: SBP, slug: "SBP", kind: "tokenVoting" },
			],
			metadataCid,
			metadataObject: (c) => (c === cid ? { title: "T", description: "No type here. Other types: treasury/grant" } : null),
			targets,
		});
		expect(result.proposals.map((p) => [p.slug, p.proposal_type, p.proposal_type_source])).toEqual([
			["SBP-1", null, null],
			["ADMIN-1", null, "derived"],
		]);
		expect(result.untyped).toEqual(["SBP-1", "ADMIN-1"]);
	});

	it("ignores a declaration on an Admin proposal: it is always derived", () => {
		const cid = "QmAdminDeclared000000000000000000000000000000";
		const result = deriveProposals([created(ADMIN, 1n, cid, [setDaoURI])], {
			plugins: [{ address: ADMIN, slug: "ADMIN", kind: "admin" }],
			metadataCid,
			metadataObject: () => ({ description: "Proposal type: treasury/grant" }),
			targets,
		});
		expect(result.proposals[0]).toMatchObject({ proposal_type: "metagov/small-change", proposal_type_source: "derived" });
	});

	it("stores proposal_type and proposal_type_source through the rebuild", async () => {
		const cid = "QmStored000000000000000000000000000000000000";
		const event = created(SBP, 4n, cid);
		await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM metadata"), env.DB.prepare("DELETE FROM proposal_reads")]);
		await env.DB.batch([
			...[...HISTORY, event].map((e) =>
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
			env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(cid, metadata("Intro\nPROPOSAL TYPE: metagov/delegate-governance"), 1),
		]);
		const derived = await rebuild(env.DB);
		const { results } = await env.DB.prepare("SELECT slug, proposal_type, proposal_type_source FROM proposals ORDER BY slug").all();
		expect(results).toEqual([
			{ slug: `${GCP}-1`, proposal_type: "metagov/small-change", proposal_type_source: "derived" },
			{ slug: `${SBP}-1`, proposal_type: "metagov/delegate-governance", proposal_type_source: "declared" },
			{ slug: "ADMIN-1", proposal_type: "metagov/small-change", proposal_type_source: "derived" },
			{ slug: "ADMIN-2", proposal_type: "metagov/major-change", proposal_type_source: "derived" },
			{ slug: "ADMIN-3", proposal_type: "metagov/major-change", proposal_type_source: "derived" },
			{ slug: "ADMIN-4", proposal_type: "metagov/major-change", proposal_type_source: "derived" },
		]);
		expect(derived.untyped).toEqual([]);
	});

	it("records an invalid declaration in the stored tables: it reads back after the rebuild, with the derived type applied", async () => {
		const invalidCid = "QmInvalidStored0000000000000000000000000000000";
		const untypedCid = "QmUntypedStored0000000000000000000000000000000";
		const invalid = created(SBP, 5n, invalidCid, [mint]);
		const plain = created(SBP, 6n, untypedCid);
		await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM metadata"), env.DB.prepare("DELETE FROM proposal_reads")]);
		await env.DB.batch([
			...[...HISTORY, invalid, plain].map((e) =>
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
			env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(invalidCid, metadata("<!-- Proposal type: treasury/foo -->"), 1),
			env.DB.prepare("INSERT INTO metadata (cid, json, fetched_at) VALUES (?, ?, ?)").bind(untypedCid, metadata("No declaration"), 1),
		]);
		const derived = await rebuild(env.DB);
		const row = derived.proposals.find((p) => p.plugin === SBP && p.proposal_id === "5")!;
		expect(row).toMatchObject({ proposal_type: "treasury/other", proposal_type_source: "derived" });

		// A later reader (a run without a rebuild, the status route) gets the same lists from D1.
		const stored = await loadInvalidTypes(env.DB);
		expect(stored).toEqual([{ slug: row.slug, plugin: SBP, proposal_id: "5", value: "treasury/foo" }]);
		expect(stored).toEqual(derived.invalidTypes);
		const plainSlug = derived.proposals.find((p) => p.plugin === SBP && p.proposal_id === "6")!.slug;
		expect(await loadUntyped(env.DB)).toEqual([plainSlug]);
		expect(await loadUntyped(env.DB)).toEqual(derived.untyped);
	});
});
