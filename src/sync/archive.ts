// Archiving (docs/PLAN.md §4 Sync step 5, §4 "Archiving", §5 `proposals`,
// `activities`).
//
// TODO(part 2, #11): not implemented yet. This is the step sync() calls once
// the cursor has reached the pinned block `F`. It is to write, once, the
// final record of every finished proposal (executed, or past its end date at
// `F`'s timestamp) whose own and plugin's metadata are stored: the outcome,
// the final tally (TokenVoting: getProposal and hasSucceeded at `F`), the
// execution evidence, and its activities (proposals.ts deriveActivities), in
// one D1 batch(). Until then it archives nothing and every proposal stays
// OPEN.

import type { Pin, RpcClient } from "./rpc";

/** Archives the finished proposals at `pin`; returns how many were archived. Not implemented yet: archives none. */
export async function archive(_client: RpcClient, _db: D1Database, _pin: Pin): Promise<number> {
	return 0;
}
