/// <reference types="vite/client" />

import { describe, expect, it } from "vitest";

// The events and functions docs/PLAN.md names, per vendored file. Held here
// independently of scripts/vendor-abis.mjs: a vendored ABI carrying anything
// else fails this test.
//
// Events: §4 "Events decoded". Functions:
// - state reads (§3, §4 step 6 and "Proposal status"): getProposal,
//   hasSucceeded, execute (simulated), isListed, addresslistLength, getVotes,
//   getPastVotes, totalSupply, hasPermission;
// - actions the proposal-type rules name (§4 "Proposal type"): plugin
//   install, update or uninstall (applyInstallation, applyUpdate,
//   applyUninstallation); grant, revoke; an upgrade (upgradeTo,
//   upgradeToAndCall); a condition change (allowSelectors, …); member changes
//   (addAddresses, removeAddresses); multisig or voting settings
//   (updateMultisigSettings, updateVotingSettings, updateMinApprovals);
//   setMetadata; setDaoURI; token mint; an ERC-20 transfer.
const PLAN_NAMES: Record<string, { events: string[]; functions: string[] }> = {
	"dao-1.4.ts": {
		events: ["Granted", "Revoked", "MetadataSet", "Executed", "NewURI"],
		functions: ["hasPermission", "grant", "revoke", "setMetadata", "setDaoURI", "upgradeTo", "upgradeToAndCall"],
	},
	"plugin-setup-processor-1.4.ts": {
		events: ["InstallationPrepared", "InstallationApplied", "UpdateApplied", "UninstallationApplied"],
		functions: ["applyInstallation", "applyUpdate", "applyUninstallation"],
	},
	"admin-1.2.ts": {
		events: ["ProposalCreated", "ProposalExecuted", "MetadataSet", "TargetSet", "Upgraded"],
		functions: [],
	},
	"multisig-1.3.ts": {
		events: [
			"ProposalCreated",
			"ProposalExecuted",
			"MetadataSet",
			"TargetSet",
			"Upgraded",
			"Approved",
			"MembersAdded",
			"MembersRemoved",
			"MultisigSettingsUpdated",
		],
		functions: [
			"getProposal",
			"hasSucceeded",
			"execute",
			"isListed",
			"addresslistLength",
			"addAddresses",
			"removeAddresses",
			"updateMultisigSettings",
			"setMetadata",
			"upgradeTo",
			"upgradeToAndCall",
		],
	},
	"token-voting-1.5.ts": {
		events: [
			"ProposalCreated",
			"ProposalExecuted",
			"MetadataSet",
			"TargetSet",
			"Upgraded",
			"VoteCast",
			"VotingSettingsUpdated",
			"VotingMinApprovalUpdated",
		],
		functions: [
			"getProposal",
			"hasSucceeded",
			"execute",
			"updateVotingSettings",
			"updateMinApprovals",
			"setMetadata",
			"upgradeTo",
			"upgradeToAndCall",
		],
	},
	"governance-erc20-1.5.ts": {
		events: ["Transfer", "DelegateChanged", "DelegateVotesChanged"],
		functions: ["getVotes", "getPastVotes", "totalSupply", "mint", "transfer"],
	},
	"execute-selector-condition-1.1.ts": {
		events: ["SelectorAllowed", "SelectorDisallowed", "NativeTransfersAllowed", "NativeTransfersDisallowed"],
		functions: ["allowSelectors", "disallowSelectors", "allowNativeTransfers", "disallowNativeTransfers"],
	},
};

const COMMIT = "8973f719c9d8259f87a638c3b65eb53ae5ff7e5e";

interface VendoredAbi {
	source: { repo: string; commit: string; path: string };
	abi: readonly { type: string; name?: string }[];
}

// Every file in abi/ except the index, so a new file cannot skip the checks.
const files = Object.fromEntries(
	Object.entries(import.meta.glob<VendoredAbi>(["../abi/*.ts", "!../abi/index.ts"], { eager: true })).map(([path, module]) => [
		path.replace("../abi/", ""),
		module,
	]),
);

/** The entries of a vendored ABI that the plan does not name. */
function notNamed(file: string, abi: VendoredAbi["abi"]): string[] {
	const allowed = PLAN_NAMES[file] ?? { events: [], functions: [] };
	return abi
		.filter((entry) => {
			if (entry.type === "event") return !allowed.events.includes(entry.name ?? "");
			if (entry.type === "function") return !allowed.functions.includes(entry.name ?? "");
			return true;
		})
		.map((entry) => `${entry.type} ${entry.name ?? ""}`.trim());
}

describe("vendored ABIs", () => {
	it("the plan-name check catches entries the plan does not name", () => {
		const abi = files["multisig-1.3.ts"]?.abi ?? [];
		const extra = [...abi, { type: "function", name: "proposalCount" }, { type: "event", name: "Initialized" }, { type: "error" }];
		expect(notNamed("multisig-1.3.ts", extra)).toEqual(["function proposalCount", "event Initialized", "error"]);
		expect(notNamed("unknown.ts", [{ type: "event", name: "Transfer" }])).toEqual(["event Transfer"]);
	});

	it("are exactly the seven plan contracts", () => {
		expect(Object.keys(files).sort()).toEqual(Object.keys(PLAN_NAMES).sort());
	});

	for (const [file, module] of Object.entries(files)) {
		describe(file, () => {
			it("records its artifacts-hub source path and commit 8973f71", () => {
				expect(module.source.repo).toBe("aragon/artifacts-hub");
				expect(module.source.commit).toBe(COMMIT);
				expect(module.source.commit.startsWith("8973f71")).toBe(true);
				expect(module.source.path).toMatch(/^abi\/[\w./-]+\.json$/);
			});

			it("holds only events and functions the plan names", () => {
				expect(notNamed(file, module.abi)).toEqual([]);
			});
		});
	}
});
