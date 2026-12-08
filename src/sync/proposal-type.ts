// Proposal types (docs/PLAN.md §4 "Proposal type", §6 Compliance rules
// "Proposal type"): every on-chain proposal gets one of DAOIP-4's types and
// the source it came from, resolved in this order:
// 1. declared: a `Proposal type: <type>` line in the raw description of the
//    verified metadata (any case, anywhere in the text, before sanitizing);
// 2. derived: the first rule of the §4 table that one of the decoded actions
//    matches;
// 3. none: no type, and the proposal is reported as untyped.
// Admin proposals have no description and are always derived.
//
// Choices the plan leaves open:
// - A declaration whose value is not one of the 13 types is ignored and
//   reported as invalid; it does not block a later valid declaration. The
//   first valid declaration wins.
// - The description may be HTML (the Aragon app's editor) or Markdown, so
//   the label may be wrapped in markup: between `Proposal type:` and the value
//   any whitespace, `&nbsp;`, HTML tags and Markdown `*`/`_` are skipped. A
//   line beginning `Other types:` never contains the label, so it is not read.
// - "A condition change (`allowSelectors`, …)" is every function of the
//   vendored ExecuteSelectorCondition ABI: allowSelectors, disallowSelectors,
//   allowNativeTransfers and disallowNativeTransfers.
// - An Admin proposal is resolved as derived even when no rule matches: its
//   type is then NULL with source `derived`, and it is still reported as
//   untyped (the plan exempts only legacy Snapshot proposals).

import type { DecodedAction } from "./actions";
import { EXECUTE_PROPOSAL_PERMISSION_ID } from "./dao";

/** DAOIP-4's proposal types, spelled as DAOIP-4 has them (§4 "Proposal type"). */
export const PROPOSAL_TYPES = [
	"treasury/grant",
	"treasury/budget",
	"treasury/investment",
	"treasury/other",
	"protocol/small-change",
	"protocol/major-change",
	"protocol/other",
	"metagov/small-change",
	"metagov/major-change",
	"metagov/delegate-governance",
	"metagov/spinout",
	"metagov/merger",
	"metagov/other",
] as const;

export type ProposalType = (typeof PROPOSAL_TYPES)[number];
export type ProposalTypeSource = "declared" | "derived";

const TYPES: ReadonlySet<string> = new Set(PROPOSAL_TYPES);

export function isProposalType(value: string): value is ProposalType {
	return TYPES.has(value);
}

/** Plugin lifecycle functions of the PluginSetupProcessor. */
export const PLUGIN_SETUP_FUNCTIONS: ReadonlySet<string> = new Set(["applyInstallation", "applyUpdate", "applyUninstallation"]);
/** Proxy upgrades, on the DAO or a plugin. */
export const UPGRADE_FUNCTIONS: ReadonlySet<string> = new Set(["upgradeTo", "upgradeToAndCall"]);
/** Condition changes: the ExecuteSelectorCondition's functions. */
export const CONDITION_FUNCTIONS: ReadonlySet<string> = new Set(["allowSelectors", "disallowSelectors", "allowNativeTransfers", "disallowNativeTransfers"]);
/** Member changes and multisig or voting settings on a plugin. */
export const MEMBER_SETTINGS_FUNCTIONS: ReadonlySet<string> = new Set([
	"addAddresses",
	"removeAddresses",
	"updateMultisigSettings",
	"updateVotingSettings",
	"updateMinApprovals",
]);

// The label, then markup or spacing, then the value (letters, digits, `/`, `-`, `_`).
const DECLARATION = /(?<![A-Za-z0-9])proposal[\s_-]*type\s*:(?:\s|&nbsp;|&#160;|&#xa0;|<[^>]*>|[*_])*([A-Za-z0-9][A-Za-z0-9/_-]*)/gi;

export interface Declaration {
	/** The first valid declared type, or null. */
	type: ProposalType | null;
	/** Declared values outside the list, lowercased, in text order. */
	invalid: string[];
}

/** Finds the `Proposal type:` declarations in a raw description. */
export function declaredType(description: string | null | undefined): Declaration {
	const out: Declaration = { type: null, invalid: [] };
	if (typeof description !== "string") return out;
	for (const match of description.matchAll(DECLARATION)) {
		const value = (match[1] as string).toLowerCase().replace(/[/_-]+$/, "");
		if (isProposalType(value)) {
			if (out.type === null) out.type = value;
		} else {
			out.invalid.push(value);
		}
	}
	return out;
}

const lower = (value: unknown) => String(value).toLowerCase();

/** A grant or revoke of an Admin plugin's EXECUTE_PROPOSAL permission (an admin change). */
function isAdminChange(action: DecodedAction, admins: ReadonlySet<string>): boolean {
	const args = action.args ?? {};
	return admins.has(lower(args._where)) && lower(args._permissionId) === EXECUTE_PROPOSAL_PERMISSION_ID;
}

function isMajor(action: DecodedAction, admins: ReadonlySet<string>): boolean {
	const fn = action.function;
	if (fn === null) return false;
	if (action.contract === "pluginSetupProcessor" && PLUGIN_SETUP_FUNCTIONS.has(fn)) return true;
	if (action.contract === "dao" && (fn === "grant" || fn === "revoke")) return !isAdminChange(action, admins);
	if (UPGRADE_FUNCTIONS.has(fn)) return true;
	return action.contract === "condition" && CONDITION_FUNCTIONS.has(fn);
}

function isSmall(action: DecodedAction, admins: ReadonlySet<string>): boolean {
	const fn = action.function;
	if (fn === null) return false;
	if (action.contract === "dao" && (fn === "grant" || fn === "revoke")) return isAdminChange(action, admins);
	if ((action.contract === "multisig" || action.contract === "tokenVoting") && MEMBER_SETTINGS_FUNCTIONS.has(fn)) return true;
	return fn === "setMetadata" || fn === "setDaoURI";
}

function isTreasury(action: DecodedAction): boolean {
	if (action.value !== "0") return true;
	if (action.contract === "token" && (action.function === "mint" || action.function === "transfer")) return true;
	return action.contract === "erc20" && action.function === "transfer";
}

/**
 * The type the §4 derivation table gives the decoded actions: the first rule
 * that any action matches, or null. `admins` are the Admin plugins' addresses.
 */
export function derivedType(actions: readonly DecodedAction[], admins: Iterable<string> = []): ProposalType | null {
	const adminSet = new Set([...admins].map(lower));
	if (actions.some((a) => isMajor(a, adminSet))) return "metagov/major-change";
	if (actions.some((a) => isSmall(a, adminSet))) return "metagov/small-change";
	if (actions.some(isTreasury)) return "treasury/other";
	return null;
}

export interface ResolvedType {
	type: ProposalType | null;
	/** declared or derived; null when there is no type (except Admin, always derived). */
	source: ProposalTypeSource | null;
	/** Invalid declared values (lowercased), for the status report. */
	invalid: string[];
}

export interface TypeInput {
	/** The raw description from the verified metadata (not sanitized), or null while pending. */
	description: string | null | undefined;
	actions: readonly DecodedAction[];
	/** True for a proposal of an Admin plugin. */
	admin: boolean;
	/** The Admin plugins' addresses. */
	admins?: Iterable<string>;
}

/** Resolves a proposal's type: declared, else derived, else none (§4 "Proposal type"). */
export function resolveProposalType(input: TypeInput): ResolvedType {
	const derived = () => derivedType(input.actions, input.admins);
	if (input.admin) return { type: derived(), source: "derived", invalid: [] };
	const declaration = declaredType(input.description);
	if (declaration.type !== null) return { type: declaration.type, source: "declared", invalid: declaration.invalid };
	const type = derived();
	return { type, source: type === null ? null : "derived", invalid: declaration.invalid };
}
