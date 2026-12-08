import { describe, expect, it } from "vitest";
import { type Hex, encodeFunctionData, toFunctionSelector } from "viem";
import { daoAbi, executeSelectorConditionAbi, governanceErc20Abi } from "../abi";
import {
	ERC20_TRANSFER_SELECTOR,
	FIXED_TARGETS,
	type RawAction,
	actionTargets,
	decodeAction,
	decodeActions,
} from "../src/sync/actions";
import { decodeLog, rpcLog } from "../src/sync/events";
import fixture from "./fixtures/aragon/logs.json";

const DAO = "0x652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd";
const ADMIN = "0x2333d0ffd18b4672418b2649753cf04c11e7c6d2";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const TOKEN = "0x55f4a38deb10823ebcd01433df4ed037733c2268";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const HOLDER = "0x042711077275b356e979f0a39f3be2c3adc2a0f7";
const EXECUTE_PROPOSAL = "0xf281525e53675515a6ba7cc7bea8a81e649b3608423ee2d73be1752cea887889";

// What discovery (#6) supplies for sb.dao.eth.
const targets = actionTargets([
	[ADMIN, "admin"],
	[GCP, "multisig"],
	["0x59E266D8d2715773ec640Dd7B1EDaC507929Efd8", "tokenVoting"],
	[TOKEN, "token"],
	[CONDITION, "condition"],
]);

/** The actions of the fixture's ProposalCreated log from `plugin`, as stored in events.args. */
function proposalActions(plugin: string): RawAction[] {
	const log = fixture.logs.find((l) => l.event === "ProposalCreated" && l.address.toLowerCase() === plugin);
	if (!log) throw new Error(`no ProposalCreated from ${plugin}`);
	const event = decodeLog(rpcLog.parse(log));
	return (JSON.parse(event?.args ?? "{}") as { actions: RawAction[] }).actions;
}

describe("decodeAction", () => {
	it("decodes the Admin proposal's real grant(where, who, permissionId) to the DAO", () => {
		const [action] = decodeActions(proposalActions(ADMIN));
		expect(action).toEqual({
			to: DAO,
			value: "0",
			data: expect.stringMatching(/^0xd68bad2c/),
			contract: "dao",
			function: "grant",
			args: { _where: ADMIN, _who: "0x6c7c3806b3cae601b1d99c017e4592753ba8d41e", _permissionId: EXECUTE_PROPOSAL },
		});
	});

	it("decodes the GC proposal's real member changes on a discovered multisig", () => {
		const actions = decodeActions(proposalActions(GCP), targets);
		expect(actions.map((a) => [a.contract, a.function, a.args])).toEqual([
			["multisig", "addAddresses", { _members: ["0x3fad8bcd2aea732d02a203c156b19205253f2a06"] }],
			["multisig", "removeAddresses", { _members: [HOLDER] }],
		]);
		// Without discovery the plugin is an unknown target.
		expect(decodeActions(proposalActions(GCP)).every((a) => a.function === null)).toBe(true);
	});

	it("decodes a mint to the SPRB token", () => {
		const data = encodeFunctionData({ abi: governanceErc20Abi, functionName: "mint", args: [HOLDER, 10n ** 18n] });
		expect(decodeAction({ to: TOKEN, value: "0", data }, targets)).toMatchObject({
			contract: "token",
			function: "mint",
			args: { to: HOLDER, amount: "1000000000000000000" },
		});
	});

	it("decodes an ERC-20 transfer with recipient and amount, on the SPRB token or any other token", () => {
		const data = encodeFunctionData({ abi: governanceErc20Abi, functionName: "transfer", args: [HOLDER, 2n ** 255n] });
		expect(data.slice(0, 10)).toBe(ERC20_TRANSFER_SELECTOR);
		const amount = (2n ** 255n).toString();
		expect(decodeAction({ to: TOKEN, value: "0", data }, targets)).toMatchObject({
			contract: "token",
			function: "transfer",
			args: { to: HOLDER, amount },
		});
		expect(decodeAction({ to: USDC, value: "0", data }, targets)).toEqual({
			to: USDC,
			value: "0",
			data,
			contract: "erc20",
			function: "transfer",
			args: { to: HOLDER, amount },
		});
	});

	it("decodes setDaoURI and setMetadata on the DAO by name", () => {
		const uri = encodeFunctionData({ abi: daoAbi, functionName: "setDaoURI", args: ["https://example.org/v1/dao"] });
		expect(decodeAction({ to: DAO, value: "0", data: uri })).toMatchObject({
			contract: "dao",
			function: "setDaoURI",
			args: { newDaoURI: "https://example.org/v1/dao" },
		});
		const meta = encodeFunctionData({ abi: daoAbi, functionName: "setMetadata", args: ["0x697066733a2f2f"] });
		expect(meta.slice(0, 10)).toBe("0xee57e36f");
		expect(decodeAction({ to: DAO, value: "0", data: meta })).toMatchObject({
			contract: "dao",
			function: "setMetadata",
			args: { _metadata: "0x697066733a2f2f" },
		});
	});

	it("decodes allowSelectors and the other condition changes on condition 0x4256…337e", () => {
		const setMetadata = toFunctionSelector("setMetadata(bytes)");
		const data = encodeFunctionData({
			abi: executeSelectorConditionAbi,
			functionName: "allowSelectors",
			args: [{ where: DAO, selectors: [setMetadata, "0xd68bad2c"] }],
		});
		expect(decodeAction({ to: "0x42560Cc7427B3814B5E32B3172B3DB781fa8337e", value: 0n, data }, targets)).toMatchObject({
			to: CONDITION,
			contract: "condition",
			function: "allowSelectors",
			args: { _newEntry: { where: DAO, selectors: [setMetadata, "0xd68bad2c"] } },
		});
		const native = encodeFunctionData({ abi: executeSelectorConditionAbi, functionName: "allowNativeTransfers", args: [DAO] });
		expect(decodeAction({ to: CONDITION, value: "0", data: native }, targets).function).toBe("allowNativeTransfers");
	});

	it("returns an unknown selector or an unknown target raw, without throwing", () => {
		const unknownSelector = "0xdeadbeef0000000000000000000000000000000000000000000000000000000000000001";
		expect(decodeAction({ to: DAO, value: "0", data: unknownSelector }, targets)).toEqual({
			to: DAO,
			value: "0",
			data: unknownSelector,
			contract: null,
			function: null,
			args: null,
		});
		const grant = encodeFunctionData({ abi: daoAbi, functionName: "grant", args: [DAO, HOLDER, EXECUTE_PROPOSAL] });
		expect(decodeAction({ to: USDC, value: "5", data: grant }, targets)).toEqual({
			to: USDC,
			value: "5",
			data: grant,
			contract: null,
			function: null,
			args: null,
		});
		// A known selector whose calldata does not decode exactly is raw too.
		for (const data of [grant.slice(0, 40), `${grant}00`, "0xd68b", "0xzz", "nothex"]) {
			const action = decodeAction({ to: DAO, value: "0", data }, targets);
			expect(action).toMatchObject({ to: DAO, value: "0", data: data.toLowerCase(), function: null, args: null });
		}
		// A transfer selector with truncated arguments on an unknown token.
		expect(decodeAction({ to: USDC, value: "0", data: ERC20_TRANSFER_SELECTOR }, targets).function).toBeNull();
	});

	it("keeps a non-zero value with empty data", () => {
		const value = 123456789012345678901234567890n;
		for (const to of [HOLDER, DAO]) {
			expect(decodeAction({ to, value, data: "0x" }, targets)).toEqual({
				to,
				value: value.toString(),
				data: "0x",
				contract: null,
				function: null,
				args: null,
			});
		}
		expect(decodeAction({ to: HOLDER, value: "1500000000000000000", data: "0x" }).value).toBe("1500000000000000000");
	});

	it("lowercases addresses and output is JSON-ready", () => {
		const data = encodeFunctionData({ abi: daoAbi, functionName: "revoke", args: [DAO, HOLDER, EXECUTE_PROPOSAL] });
		const action = decodeAction({ to: "0x652Bfd63FE50Ea2F6D0163a7FAF1E8f21C2870CD", value: "0", data: data.toUpperCase().replace("0X", "0x") as Hex });
		expect(action.function).toBe("revoke");
		expect(JSON.parse(JSON.stringify(action))).toEqual(action);
	});

	it("fixes only the DAO and the PluginSetupProcessor as targets", () => {
		expect([...FIXED_TARGETS]).toEqual([
			[DAO, "dao"],
			["0xe978942c691e43f65c1b7c7f8f1dc8cdf061b13f", "pluginSetupProcessor"],
		]);
		expect(targets.get(CONDITION)).toBe("condition");
		expect(targets.get("0x59e266d8d2715773ec640dd7b1edac507929efd8")).toBe("tokenVoting");
	});
});
