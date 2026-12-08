// The rebuild of the `permissions` table (docs/PLAN.md §4 "Derived data",
// Permissions; §5 `permissions`).
//
// A pure function of the stored events: the DAO's `Granted` minus `Revoked`,
// keyed by (where, who, permissionId), keeping the grant's tx and log index as
// the permission's evidence. `ALLOW_FLAG` (and address(0), as in discovery)
// as the condition means no condition: `condition_addr` is NULL. `ANY_ADDR`
// is stored as it is.
//
// `condition_state` (the plan is silent on its shape) is the guarding
// condition contract's current state, from its own SelectorAllowed,
// SelectorDisallowed, NativeTransfersAllowed and NativeTransfersDisallowed
// events, as the JSON text of ConditionState:
//   {"selectors": [{"where", "selector", "function"}], "nativeTransfers": [where]}
// `selectors` is sorted by (where, selector); `function` is the selector's
// function name in the vendored ABI of the `where` contract's kind, or null
// when the contract or the selector is not known. `nativeTransfers` lists the
// sorted `where` addresses the condition lets receive ETH. A selector
// condition with no events yet has both lists empty.
//
// `condition_state` is NULL when there is no condition, and also when the
// condition is not a selector condition: a plugin's own helper condition
// (such as the ones guarding ANY_ADDR's EXECUTE_PROPOSAL), whose state is not
// kept in events. A condition counts as a selector condition when `targets`
// names it "condition" (discovery's role "condition" entries) or when it has
// emitted any of the four condition events.

import type { Hex } from "viem";
import { type ActionTargets, FIXED_TARGETS, FUNCTIONS_BY_KIND } from "./actions";
import { DAO_ADDRESS } from "./dao";
import { ALLOW_FLAG } from "./discovery";
import type { DecodedEvent } from "./events";

/** The ExecuteSelectorCondition events that make up its state. */
export const CONDITION_EVENTS = ["SelectorAllowed", "SelectorDisallowed", "NativeTransfersAllowed", "NativeTransfersDisallowed"] as const;

/** OSx PermissionManager's ANY_ADDR: a grant to (or on) anyone. Stored as it is. */
export const ANY_ADDR: Hex = "0xffffffffffffffffffffffffffffffffffffffff";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface AllowedSelector {
	where: Hex;
	selector: Hex;
	function: string | null;
}

export interface ConditionState {
	selectors: AllowedSelector[];
	nativeTransfers: Hex[];
}

export interface PermissionRow {
	where_addr: Hex;
	who_addr: Hex;
	permission_id: Hex;
	condition_addr: Hex | null;
	/** JSON text of ConditionState, or null when there is no condition. */
	condition_state: string | null;
	granted_tx: Hex;
	granted_log_index: number;
}

type Args = Record<string, unknown>;
const argsOf = (event: DecodedEvent): Args => JSON.parse(event.args) as Args;
const lower = (value: unknown): Hex => String(value).toLowerCase() as Hex;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The condition a Granted names, or null for ALLOW_FLAG and address(0). */
export function conditionOf(condition: unknown): Hex | null {
	const address = lower(condition);
	return address === ALLOW_FLAG || address === ZERO_ADDRESS ? null : address;
}

/**
 * The current state of the condition contract at `condition`, from its own
 * events (any others are ignored). `targets` names the functions.
 */
export function conditionState(condition: Hex, events: readonly DecodedEvent[], targets: ActionTargets = FIXED_TARGETS): ConditionState {
	const selectors = new Map<string, { where: Hex; selector: Hex }>();
	const native = new Set<Hex>();
	const sorted = [...events].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
	for (const event of sorted) {
		if (event.address !== condition) continue;
		const args = argsOf(event);
		const where = lower(args.where);
		switch (event.name) {
			case "SelectorAllowed":
			case "SelectorDisallowed": {
				const selector = lower(args.selector);
				const key = `${where} ${selector}`;
				if (event.name === "SelectorAllowed") selectors.set(key, { where, selector });
				else selectors.delete(key);
				break;
			}
			case "NativeTransfersAllowed":
				native.add(where);
				break;
			case "NativeTransfersDisallowed":
				native.delete(where);
				break;
		}
	}
	return {
		selectors: [...selectors.values()]
			.sort((a, b) => compare(a.where, b.where) || compare(a.selector, b.selector))
			.map(({ where, selector }) => {
				const kind = targets.get(where);
				return { where, selector, function: (kind && FUNCTIONS_BY_KIND[kind].get(selector)?.name) ?? null };
			}),
		nativeTransfers: [...native].sort(compare),
	};
}

/**
 * The current permissions: the DAO's Granted minus Revoked, each with the
 * log of the grant in force and its condition's state (see the header for
 * when that is null). Events may come in
 * any order. A later Granted for a triple that is already granted replaces
 * it (OSx does not emit one, but the latest grant is the one in force).
 * Rows are sorted by (where_addr, who_addr, permission_id).
 */
export function derivePermissions(events: readonly DecodedEvent[], targets: ActionTargets = FIXED_TARGETS): PermissionRow[] {
	const sorted = [...events].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
	const grants = new Map<string, { where: Hex; who: Hex; permissionId: Hex; condition: Hex | null; event: DecodedEvent }>();
	for (const event of sorted) {
		if (event.address !== DAO_ADDRESS || (event.name !== "Granted" && event.name !== "Revoked")) continue;
		const args = argsOf(event);
		const where = lower(args.where);
		const who = lower(args.who);
		const permissionId = lower(args.permissionId);
		const key = `${where} ${who} ${permissionId}`;
		if (event.name === "Granted") grants.set(key, { where, who, permissionId, condition: conditionOf(args.condition), event });
		else grants.delete(key);
	}
	const selectorConditions = new Set<string>();
	for (const [address, kind] of targets) if (kind === "condition") selectorConditions.add(address);
	for (const event of sorted) if ((CONDITION_EVENTS as readonly string[]).includes(event.name)) selectorConditions.add(event.address);
	const states = new Map<Hex, string | null>();
	const stateOf = (condition: Hex): string | null => {
		if (!states.has(condition)) {
			states.set(condition, selectorConditions.has(condition) ? JSON.stringify(conditionState(condition, sorted, targets)) : null);
		}
		return states.get(condition) ?? null;
	};
	return [...grants.values()]
		.sort((a, b) => compare(a.where, b.where) || compare(a.who, b.who) || compare(a.permissionId, b.permissionId))
		.map(({ where, who, permissionId, condition, event }) => ({
			where_addr: where,
			who_addr: who,
			permission_id: permissionId,
			condition_addr: condition,
			condition_state: condition === null ? null : stateOf(condition),
			granted_tx: event.tx,
			granted_log_index: event.log_index,
		}));
}
