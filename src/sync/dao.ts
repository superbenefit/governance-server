// Fixed addresses and blocks of sb.dao.eth (docs/PLAN.md §3 "The DAO"), in
// the D1 encoding (lowercase 0x hex).

import { type Hex, keccak256, toBytes } from "viem";

/** sb.dao.eth, Aragon OSx 1.4 on Ethereum mainnet. */
export const DAO_ADDRESS = "0x652bfd63fe50ea2f6d0163a7faf1e8f21c2870cd" as const;

/** The block the DAO was created in; sync starts here when sync_state.cursor_block is NULL. */
export const DAO_CREATION_BLOCK = 26_329_757;

/** The OSx PluginSetupProcessor that emits install, update and uninstall events for the DAO. */
export const PLUGIN_SETUP_PROCESSOR_ADDRESS = "0xe978942c691e43f65c1b7c7f8f1dc8cdf061b13f" as const;

/** keccak256("EXECUTE_PROPOSAL_PERMISSION"): the permission an Admin plugin's admins hold on it. */
export const EXECUTE_PROPOSAL_PERMISSION_ID: Hex = keccak256(toBytes("EXECUTE_PROPOSAL_PERMISSION"));

/** The slug (process key) of the Operational Governance body, whose signers are the DAO's cells. */
export const CELL_BODY_SLUG = "CELL";
