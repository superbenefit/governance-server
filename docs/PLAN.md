# SuperBenefit Governance: System Plan

Status: **proposal** (2026-12-01). This supersedes `HONO_BACKEND_PLAN.md`, `GOVERNANCE_LEDGER.md` and the site's `GOVERNANCE_UI_PLAN.md`.

Background research (Aragon tooling, on-chain structure of `sb.dao.eth`) lives in `superbenefit/governance-site/.docs/research/`.

---

## 0. Overview

There are two syncs, and they have different jobs:

```
  Ethereum · IPFS · Blockscout   (Snapshot: imported once)
          │
          │  SYNC A: sources → server  (writes our database)
          │    A1. Discovery poll  every 12 h       new proposals, structure, members, settlements
          │    A2. Active watch    while viewed     tallies and state of active proposals only
          ▼
  governance-server  (Hono Worker + D1)     ← our own copy; all serving comes from here
          │
          │  SYNC B: server → site  (reads only)
          │    pull through a service binding, edge-cached per data class
          ▼
  governance-site  (Astro Worker)           ← docs are static from the git submodule
```

The only data that changes on a timescale anyone cares about is **active proposals**, so they are the only thing watched closely. Everything else (structure, members, new proposals, settlements) is picked up by a discovery poll every 12 hours. The legacy Snapshot space is retired, so it is imported once and never synced again.

---

## 1. Requirements

### Functional

| ID | Requirement |
|---|---|
| F1 | Show the DAO's **structure**: governance bodies, their rules, and who can do what (permissions). |
| F2 | Show **members** of each body (token holders, signers, admins), with ENS names where available. |
| F3 | Show **proposals** from Aragon (all bodies) and the legacy **Snapshot** space, with votes and actions. |
| F4 | **Active** proposals are shown as live/provisional; **settled** proposals as an immutable archive, rendered differently. |
| F5 | Every on-chain-derived record shows its **evidence** (contract, block, tx, log) with Blockscout and Etherscan links. |
| F6 | Readers can **validate** records themselves against on-chain data, in their browser, without trusting us. |
| F7 | Show governance documents (agreements and policies). This already works via the site's git submodule. |

### Quality

| ID | Requirement |
|---|---|
| Q1 | **Self-owned store.** The site is served from our data. An outside service failing never stops serving; it only makes data older, and the age is shown. |
| Q2 | **Correct and complete.** Records match the chain, and no on-chain record is missing. Both are checkable. |
| Q3 | **Minimal upstream traffic.** Calls are proportional to need, with an upper bound that request volume can't raise. |
| Q4 | **Secure.** Public routes are read-only, validated and bounded, and secrets are minimal. |
| Q5 | **Minimal.** The fewest components, tables, dependencies and moving parts that meet the above. |
| Q6 | **No Aragon dependency.** Their API is undocumented and being retired. |

### Freshness (what "up to date" means)

| Data | Required freshness |
|---|---|
| New proposals, structure, members | within **12 h** (adjustable). Votes run for days, so a proposal appearing a few hours late costs nothing. |
| Active proposal tallies and state | about **1 min** while someone is looking |
| Settled proposals | never change after settlement |

### Constraints

| ID | Constraint |
|---|---|
| C1 | Cloudflare Workers + D1. The existing resources (Worker names, domains, `governance-db`) are reused. |
| C2 | The existing server and site code are proofs of concept and are **rewritten**, not migrated. |
| C3 | Cloudflare Web3 gateways are **unavailable**: not enabled on the account, and closed to new sign-ups. |
| C4 | An interactive UI (voting, proposing) is later work. This plan only avoids blocking it. |

---

## 2. Facts that shape the design

All checked on 2026-12-01.

- **Small, slow data.** The DAO was created at block 26,329,757 (about 207k blocks ago). It has 6 contracts (DAO, Admin, two Multisigs, TokenVoting, SPRB token), 5 proposals, 57 token holders and a few dozen events.
- **The lifecycle getters exist in the plugin ABIs** (`aragon/artifacts-hub`):
  - Multisig: `getProposal → (executed, approvals, parameters, …)`, `canExecute`, `hasSucceeded`
  - TokenVoting: `getProposal → (open, executed, parameters, tally, …)`, `canExecute`, `hasSucceeded`
  - Admin: `canExecute` and `hasSucceeded` only, with no `getProposal`
- **`canExecute` is not a safe "is it done?" signal.** On the Admin plugin it returns `true` for an already-executed proposal (ADMIN-4). Lifecycle is therefore decided **per plugin type** (§3).
- **Batched reads at the `finalized` tag work.** Multicall3 at `blockTag: 'finalized'` and `eth_getLogs` up to `'finalized'` both worked against publicnode, keyless.
- **Body names and process keys are on-chain.** `getMetadata()` returns an IPFS link to the JSON. Admin has no metadata, so its name comes from config.
- **Blockscout API v2 is a usable independent source.** It is keyless, sends `access-control-allow-origin: *`, allows about 180 requests per minute, and returns full decoded log history per address.
- **Free RPC endpoints vary widely.** Most cap `eth_getLogs` at 10–5,000 blocks. Two passed our whole workload (§12): PublicNode for steady state and Pocket Network for everything including backfill.
- **Public IPFS gateways are unreliable.** `ipfs.io`, `dweb.link` and `w3s.link` refuse server-side fetches; the Pinata gateways answer.
- **The whole history is 256 events in 10 transactions.** Backfilling it took 23 `eth_getLogs` calls (17 s) on Pocket.
- **Provider limits vary from one request to the next.** Pocket accepted 10k-block ranges twice, then a different backend refused anything over 1,000 blocks. PublicNode refuses history more than about 10–40k blocks back, and the cutoff varies.
- **`proposalCount()` reverts on all three plugins** (OSx 1.4 proposal ids are hashes). Proposals can only be enumerated from events.
- **On-chain totals exist for cross-checking:** `addresslistLength()` on each multisig (GCP 6, Operational 2), `totalSupply()` and `getVotes(addr)` on the token, and `hasPermission(where, who, id, data)` on the DAO.
- **Installed plugin builds** (from `implementation()`, matched against the artifacts-hub address book): Multisig release 1 build 3 and TokenVoting release 1 build 5. Admin is not a proxy; its ABI version still needs confirming.
- **Both providers support** `eth_getLogs` by `blockHash`, `eth_getBlockReceipts`, and `eth_call` with state overrides.
- **`eth_getProof` only works at `latest`** on both providers ("maximum proof window"). Historical state can't be proven through these RPCs; historical **events** can (next point).
- **The receipts-root check works.** Rebuilding a block's receipts trie from `eth_getBlockReceipts` (205 receipts) reproduced the header's `receiptsRoot` exactly, on both providers (400 ms and 1.3 s). That proves an event is genuine *and* that the block's event list is complete.
- **D1 `governance-db` exists and is empty.**

---

## 3. Data classes and lifecycle

| Class | Changes when | Updated by | Cached on site for |
|---|---|---|---|
| **Structure**: bodies, settings, permissions | rarely (a governance action) | A1 discovery | 1 h |
| **Members**: holders, signers, admins, names | rarely | A1 discovery | 1 h |
| **Active proposals** | constantly while voting is open | A2 active watch (plus A1) | 60 s |
| **Settled proposals** | never (immutable archive) | written once at settlement | 1 day, `immutable` |
| **Snapshot proposals** | never (legacy archive) | one-time import | 1 day, `immutable` |

### When is a proposal settled?

The answer comes from contract signals, evaluated at a **finalized** block. No date or threshold maths decides it; maths is only used to *explain* a result.

| Plugin | Settled when | Otherwise |
|---|---|---|
| Admin | `ProposalExecuted` is present. Execution is atomic with creation. | n/a |
| Multisig | `executed == true`, or `!canExecute` and past the contract-reported `endDate` | active |
| TokenVoting | `executed == true`, or `open == false && !canExecute` | active. This includes *passed but not yet executed*, which can still change. |
| Unknown plugin, or an `Upgraded` event seen | never auto-settles; flagged for review | active |

Before implementing, confirm two things against the pinned plugin sources:

- Multisig refuses execution after `endDate`.
- TokenVoting has no execution expiry.

If either is wrong, the rule changes; the principle doesn't.

### At settlement

1. **Build the record from events only**, so that every fact in it can be proven from the chain's history (§13):
   - proposal fields, metadata CID and actions come from `ProposalCreated`;
   - the tally is the sum of `VoteCast.votingPower` by option, or the count of `Approved`;
   - execution comes from `ProposalExecuted`.
   - The getter reads at the finalized block (`getProposal`) are only a consistency check: they must agree with the event-derived values, or the proposal doesn't settle.
2. **Prove the blocks.** For each block holding one of the proposal's events, rebuild the receipts root from `eth_getBlockReceipts` and compare it with the header. Do this on both providers.
3. **Hash** the record with **RFC 8785 (JCS) + SHA-256**.
4. **Check completeness against Blockscout:** every `ProposalCreated` for that plugin must be in our store, and the proposal's events must match.
5. **Never update** archive rows. If a check can't run (a source is down), the record shows "validation pending" and is retried on the next A1 run.

---

## 4. Sync A: sources → server

Sync A is the only code that calls outside services. It lives in `ledger/` and is the only writer to the database.

### A1. Discovery poll: every 12 hours (cron `17 */12 * * *`)

This picks up everything that isn't an active tally.

1. **Pin the run to one block:** `eth_getBlockByNumber('finalized')` gives `F` (number and hash). Every read in the run uses `F`, so the run sees one consistent state.
2. **One batched request to the primary provider:**
   - `eth_getLogs({ address: [watched contracts], topics: [[topic0 of each event we decode]], fromBlock: cursor+1, toBlock: F })`
   - Multicall3 at `F`:
     - lifecycle reads (`getProposal`, `canExecute`, `hasSucceeded`) for every active proposal
     - **cross-checks** of the stored projections: `addresslistLength()` per multisig, `totalSupply()` and `getVotes(holder)` for every holder, and `hasPermission(...)` for every stored permission
3. **The same `eth_getLogs` on the secondary provider.** Both must return the same set of `(blockHash, txHash, logIndex)`. Nodes have been documented silently dropping logs, so a mismatch means **don't apply and don't advance**: record the error and retry next run.
4. **Apply events in block order:**
   - `ProposalCreated` → new active proposal (and queue its metadata CID)
   - `Granted` / `Revoked` → permissions (a new plugin gaining EXECUTE is added to the watched contracts and rescanned from its install block)
   - members (`MembersAdded` / `MembersRemoved`, `Transfer`, `DelegateVotesChanged`)
   - settings and metadata events
   - `Upgraded` → flag the plugin
5. **Check the projections** against the step-2 cross-check results. Any disagreement (for example, a signer set whose size isn't `addresslistLength()`) marks the run failed and doesn't advance the cursor.
6. **Settle** any active proposal that now meets the §3 rule (receipts-root proof + Blockscout completeness).
7. **Fetch** pending IPFS CIDs (verified against the hash), resolve ENS names for new addresses (one multicall), and retry pending validations.
8. **Advance** the cursor to `F` (store its hash), and record `synced_at` and any `last_error`.

A 12 h window is about 3,600 blocks. The log fetch uses **adaptive chunking**: try the whole range, halve it on a range error, and grow it back after successes. Limits differ between backends of the same provider, so no fixed chunk size is safe. The one-time backfill (block 26,329,757 onwards, about 208k blocks) uses Pocket, because PublicNode doesn't serve that much history.

### A2. Active watch: active proposals only, only while someone is looking

1. A server request that touches an active proposal checks its `observed_at`.
2. If it's older than 60 s, the server runs `refreshActive()` in the background (`ctx.waitUntil`) and returns the current data immediately.
3. `refreshActive()` is **single-flight** (a D1 lease row) and sends **one** request: Multicall3 at `latest` and at `finalized` for all active proposals.
   - It stores the observation (tally, flags, `observed_block`).
   - It settles anything that meets the §3 rule at the finalized read.
4. If there are no active proposals, or nobody is viewing one, A2 makes **no calls**.

A2 doesn't scan for new proposals; that is A1's job. A vote cast a minute ago shows up in the live tally via A2. Its event row is added at the next A1 run, once final.

### Sources

| Source | Used by | For |
|---|---|---|
| Ethereum RPC: **PublicNode** (primary) and **Pocket Network** (secondary), both keyless (§12) | A1, A2 | events, contract state, ENS |
| Blockscout API | A1 (settlement validation), backfill fallback | an independent check |
| IPFS via the Pinata gateways | A1 | metadata. Each CID is fetched once and verified against its hash, so any gateway is safe. |
| Snapshot GraphQL | one-time import (the space is retired) | the legacy archive |
| **Aragon API** | **not used** | Names come from the chain and IPFS, numbering is derived, and actions are decoded with ABIs. |

### Call budget

| Activity | Upstream requests |
|---|---|
| A1 discovery | 2 runs/day × 3 requests (finalized header; primary logs + multicall batch; secondary logs) + per settlement ~4 (block header + receipts on 2 providers) + 1 Blockscout + 1 per new CID |
| A2 active watch | at most 1/min, and only while an active proposal is being viewed; 0 otherwise |
| Snapshot | once, at import |

Site and API traffic can't raise these numbers: A1 is on a schedule, and A2 is single-flight with a 60 s floor.

---

## 5. Sync B: server → site

The site **pulls**. The server never pushes, and there are no rebuilds or deploy hooks for data changes.

- **Docs pages** (agreements, policies) are static, built from the submodule.
- **Governance pages** render on demand. Each one calls the server through a **service binding**, and the response is edge-cached according to the data class in §3:

| Page | Data class | Edge cache |
|---|---|---|
| `/governance`, `/governance/[body]`, `/members`, `/members/[address]` | structure / members | 1 h, `stale-if-error` |
| `/proposals` (list) | mixed | 1 h; active rows show their "as of" time |
| `/proposals/[slug]`, active | active | 60 s, `stale-if-error`. A cache miss reaches the server, which may trigger A2. |
| `/proposals/[slug]`, settled or Snapshot | archive | 1 day, `immutable` |
| `/governance/ledger` | sync status | 5 min |

Worst case for a new proposal to reach the site: the 12 h A1 interval plus the 1 h list cache. Active tallies are at most about 2 minutes old while being viewed (60 s cache plus 60 s A2 floor).

Use Astro 7 route caching if the Cloudflare adapter supports it; otherwise use the Cache API in middleware.

---

## 6. Server (`governance-server`)

### Layout

```
src/
  index.ts        Worker entry: fetch → app, scheduled → ledger/discover
  app.ts          Hono app: middleware, routes, error handler
  routes.ts       GET handlers; zod-validated params; db reads; may schedule A2
  db/
    schema.sql    the only migration for v1
    read.ts       read queries (routes)
    write.ts      write queries (ledger only)
  ledger/
    config.ts     chain id, start block, DAO address, admin name, pinned ABIs
    rpc.ts        JSON-RPC batch client, ordered failover, timeouts, size caps
    discover.ts   A1
    active.ts     A2
    apply.ts      event → table writes (pure; fixture-tested)
    lifecycle.ts  §3 rules
    archive.ts    settlement record, JCS hash, Blockscout validation
    ipfs.ts       fetch-by-CID with hash verification
    snapshot.ts   legacy import
```

**Runtime dependencies:** `hono`, `zod`, `@hono/zod-openapi`, `viem`, an RFC 8785 implementation, and `@ethereumjs/mpt` + `@ethereumjs/rlp` (receipts-root proofs; also used by the site's validator).

### Schema (D1 `governance-db`)

| Table | Contents |
|---|---|
| `sync_state` | one row: `cursor_block`, `cursor_hash`, `synced_at`, `last_error`, `active_lease_until` |
| `contracts` | `address`, `kind`, `body_slug`, `name`, `process_key`, `metadata_cid`, `settings` (JSON), `installed_block`, `flagged` |
| `events` | the finalized ledger, stored **raw** (`block`, `block_hash`, `tx`, `tx_index`, `log_index`, `address`, `topics`, `data`) plus the decoded `name` and `args`. PK `(block_hash, log_index)`. Raw fields let anyone re-verify without trusting our decoding. |
| `proposals` | `source`, `plugin`, `proposal_id`, `number`, `slug`, `metadata` (JSON), `metadata_cid`, `stage` (active/settled), `observation` (JSON), `observed_block`, `observed_at`, `settled_block`, `record` (JSON), `record_hash`, `validated_at` |
| `members` | `body_slug`, `address`, `role`, `weight`, `since_block` |
| `permissions` | `where_addr`, `who_addr`, `permission_id`, `condition_addr`, `granted_block` |
| `names` | `address`, `ens`, `resolved_at` |

Votes and approvals are `events` rows, queried by proposal id.

### API (read-only)

| Route | Returns |
|---|---|
| `GET /v1/dao` | identity, bodies (rules, settings), permissions |
| `GET /v1/proposals?body=&stage=&source=&cursor=` | list, ≤50 per page |
| `GET /v1/proposals/{slug}` | proposal, votes, actions, evidence, `record_hash`, validation state |
| `GET /v1/members?body=`, `GET /v1/members/{address}` | members, memberships, votes cast |
| `GET /v1/status` | `cursor_block`, `synced_at`, `last_error`, pending validations |
| `GET /v1/openapi.json` | generated from the route schemas |

Every response includes `dataAsOf`. Active proposals also carry `observedAt` and `observedBlock`.

### Security

- **Surface:** `GET`/`HEAD` only. No write endpoints, webhooks, internal routes or auth in v1.
- **Input:** Zod on every parameter. Addresses are checked with `isAddress` and checksum-normalised; slugs match a pattern; page size is capped.
- **Bounded cost:** handlers only read D1. The only upstream work a request can cause is A2, which is single-flight with a 60 s floor and touches only active proposals.
- **Outbound calls:** a timeout and a response size cap on every one. Responses are Zod-validated before use.
- **Headers:**
  - `hono/secure-headers` with CSP `default-src 'none'`
  - CORS `*` without credentials (the data is public)
  - `Cache-Control` set per data class (§5)
- **Abuse:** the Workers rate-limit binding, applied per IP, as a coarse guard.
- **Errors:** a single JSON error envelope. Upstream errors and stack traces are never echoed.
- **Content:** the API returns proposal text as markdown and never as HTML. The site renders it with a sanitising renderer.
- **Secrets:** none required in v1. The RPC URLs are keyless and are plain config vars (`RPC_URLS`), so a keyed provider can be swapped in later as a secret without code changes.
- **Supply chain:** lockfile committed, ABIs vendored at a pinned commit, minimal dependencies.

---

## 7. Site (`governance-site`)

- **Rebuild on Astro 7 + Starlight + `@astrojs/cloudflare`.**
  - Keep: the governance submodule, the domains, and the design tokens if still wanted.
  - Drop: everything else, including the Snapshot loader and the custom sidebar and page-frame overrides.
- **Pages:**
  - `/governance` (structure + "who can do what")
  - `/governance/[body]`
  - `/proposals`, `/proposals/[slug]`
  - `/members`, `/members/[address]`
  - `/governance/ledger` (sync status + validation tools)
  - Docs pages stay static.
- **Active vs settled rendering:**
  - Active: "Live: as of block N, provisional", with the voting window and flags as reported by the contract.
  - Settled: "Archived", the `record_hash`, and "Validated ✓ (Blockscout)" or "validation pending".
- **Receipt panel** on every ledger record:
  - contract, event, block, tx, log index, IPFS CID
  - links to Blockscout (tx, address, logs) and Etherscan (tx `#eventlog`, address)
  - "Download record" (JSON)
- **Validator island.** Loaded on click and run in the reader's browser (viem + `@ethereumjs/mpt`/`rlp`). The reader picks the sources: two or more of Blockscout (the default), their wallet (EIP-1193, read-only), or a custom RPC URL.
  - **Settled record:** for each block in the record's evidence:
    1. Fetch the header by hash from at least two sources, and require them to agree.
    2. Fetch `eth_getBlockReceipts`, rebuild the receipts root, and require it to match the header.
    3. Find each event by `logIndex`, decode it and compare it with the displayed fields.
    - Then recompute the tally from the events, and recompute the JCS + SHA-256 record hash.
    - No historical state reads are needed, because every archived fact comes from an event.
  - **Active record:** read `getProposal` / `canExecute` at `latest` and compare with what's displayed. This is provisional by definition.
  - **Optional "trustless" mode** (later): verify the headers with the Colibri stateless client (§13) instead of relying on agreement between sources.
  - **Completeness:** list the plugin's `ProposalCreated` logs on Blockscout and compare the count and ids.
  - **IPFS:** hash the fetched bytes and compare with the CID.
- **UI components:**
  - Read-only display uses plain Astro components, following gov-ui-kit's status vocabulary and voting breakdowns.
  - gov-ui-kit itself (GPL-3.0, React 19, wagmi 3) is reconsidered for the interactive work. That first needs a license on the site repo.

---

## 8. Failure behaviour

| Failure | Effect |
|---|---|
| RPC provider down | Fail over to the other provider (Blockscout can also serve logs). If both are down, data ages and `dataAsOf` and the site banner show it. A1 retries at its next run; A2 retries on the next view after 60 s. |
| Blockscout down | Settled records show "validation pending" until a later A1 run succeeds. The browser validator offers wallet or RPC sources instead. |
| IPFS down | New proposals show "metadata pending" and are retried each A1 run. Metadata fetched earlier is already in D1. |
| Snapshot down | No effect: it's an imported archive. |
| Server or D1 down | The site serves edge-cached pages (`stale-if-error`); docs pages are static. |
| Bug in our ingestion | Settlement validation against Blockscout catches mismatches and missing proposals per plugin. Readers can run the same checks. |

---

## 9. Not in v1

| Item | Reason |
|---|---|
| Hats roles | Not needed for F1–F3. Add as another A1 source when roles are displayed. |
| MCP endpoint | No current consumer. It would be a thin layer over `db/read.ts`. |
| Governance docs in the API | The site already has them via the submodule (F7). |
| DAOIP-2 views | No current consumer. |
| Our own IPFS pinning | Our verified copy is in D1. Pinning only helps third parties; revisit if Aragon's pins disappear. |
| Interactive voting/proposing | Later (C4). Writes go from the wallet straight to the chain. A new proposal created through our UI could request an immediate A1 run through a bounded `POST /v1/sync` (single-flight, rate-limited); wallet sign-in via the existing `sb-auth`. |

---

## 10. Build order

1. **Server core:**
   - `schema.sql`, `ledger/` (rpc, discover, active, apply, lifecycle), `db/` and the `/v1` routes
   - fixture tests (`test/fixtures/aragon/`) for `apply` and `lifecycle`, including the Admin `canExecute` case
   - backfill from block 26,329,757
   - a one-time manual comparison against Aragon's app for `sb.dao.eth`
2. **Settlement and archive:** `archive.ts` (JCS hash, Blockscout check), then settle the 4 executed admin proposals.
3. **Snapshot import** (one-time; the space is retired).
4. **Site rebuild:** docs pages, governance pages, receipts and links (Sync B).
5. **Browser validator.**
6. **Cut-over:** deploy the new server and site over the old Workers.

---

## 11. Decisions made

| Question | Decision |
|---|---|
| Snapshot space | Retired: import once, never sync. |
| Discovery interval | 12 h to start (cron `17 */12 * * *`). |
| RPC providers | Two keyless public RPCs: PublicNode (primary) and Pocket Network (secondary). Evidence in §12. |
| Site license | No preference. Use **MIT** for the site code now. If gov-ui-kit (GPL-3.0) is later bundled for interactive work, the shipped bundle as a whole is GPL; MIT code is compatible with that, so nothing needs relicensing. |

---

## 12. RPC research

**Method.** A probe ran our actual workload against 24 keyless mainnet endpoints, taken from the Chainlist registry plus known providers. Endpoints with embedded third-party API keys and endpoints flagged `tracking: yes` were excluded. It ran twice, on 2026-12-01, from this development sandbox. Tests per endpoint:

1. **Batch:** a JSON-RPC batch of `[eth_getBlockByNumber('finalized'), eth_blockNumber]` (needed for one-request syncs).
2. **12 h logs:** `eth_getLogs` for our 6 contracts over the last 3,700 blocks, up to `'finalized'` (one A1 run).
3. **Historic logs:** `eth_getLogs` over blocks 26,329,757–26,339,757 (10k blocks of backfill; the right answer is 43 logs).
4. **Multicall:** Multicall3 `canExecute` at `blockTag: 'finalized'` (A1/A2 lifecycle reads).

**Results** (✓ = both runs; "1/2" = one run):

| Endpoint | Batch | 12 h logs | Historic logs | Multicall | Latency | Notes |
|---|---|---|---|---|---|---|
| **ethereum-rpc.publicnode.com** | ✓ | ✓ | ✗ archive needs a token | ✓ | 235–303 ms | Allnodes; `tracking: none`. Fastest. Full steady-state support. |
| **eth.api.pocket.network** | ✓ | ✓ | ✓ (43 logs) | ✓ | 608–1094 ms | POKT decentralised network; `tracking: none`. The only endpoint that passed everything both times. |
| ethereum.public.blockpi.network | ✓ | ✓ | ✗ (5k-block limit; chunkable) | ✓ | 551–767 ms | `tracking: limited`. Good third option. |
| rpc.mevblocker.io | ✓ | ✓ | ✓ | 1/2 | 292–475 ms | 10k-block limit. Its multicall failed on the rapid second run. |
| rpc-eth.blockmachine.io | ✓ | ✓ | ✗ (10k max; chunkable) | ✓ | 236–723 ms | Unknown operator; passed, but no track record. |
| xrpc.cl/eth | ✓ | ✓ | ✗ (backend syncing) | ✓ | 462–839 ms | Inconsistent backend. |
| rpc.flashbots.net | ✓ | ✗ 2,000-block max | ✗ | ✗ | ~200–400 ms | Multicall failed. |
| eth.blocktailor.com | ✓ | ✗ 1,000 max | ✗ | ✓ | | |
| eth.drpc.org | ✓ | ✗ 100 max (free) | ✗ | 1/2 | | |
| public.1rpc.io, ethereum-public.nodies.app | ✓ | ✗ 50 max | ✗ | 1/2 · ✓ | | |
| eth.blockrazor.xyz, ethereum-json-rpc.stakely.io | ✓ | ✗ 25 max | ✗ | ✓ | | |
| eth-mainnet.public.blastapi.io | ✓ | ✗ 10 max | ✗ | ✓ | | |
| ethereum-mainnet.rpc.thyme.sh | ✓ | ✗ (128-block history, 5 units/s) | ✗ | ✓ | | |
| eth.meowrpc.com | ✓ | ✗ `eth_getLogs` unsupported | | | | rate-limited (429) |
| eth.merkle.io | 1/2 | ✗ rate limited | ✗ | ✗ | | |
| api.zan.top | ✓ | ✗ | ✗ | ✗ | | errors without message |
| eth.api.onfinality.io, rpc.ankr.com | ✗ | | | | | require an API key |
| eth.llamarpc.com (HTTP 525), rpc.nodeflare.app (403), rpc.polysplit.cloud (HTML), 0xrpc.io (fetch failed) | ✗ | | | | | 525/403/HTML came from the servers; "fetch failed" is inconclusive from the sandbox |

**Choice:**

- **Primary: PublicNode.** It passed the whole steady-state workload (A1 + A2) on both runs, has the lowest latency, comes from an established operator, and has no tracking.
- **Secondary: Pocket Network.** It passed everything, including historic logs, on both runs. It is run by a different organisation on decentralised infrastructure, so its failures shouldn't correlate with PublicNode's.
- **Backfill** (one-time, about 208k blocks): Pocket with adaptive chunking. A test backfill took 23 calls and 17 s, including one 1,000-block limit from a different Pocket backend. Blockscout's per-address log API is the fallback. PublicNode can't serve it (archive token required beyond roughly 10–40k blocks).
- **Steady state** (A1 every 12 h, about 3,600 blocks): both providers, with logs compared between them (§13 rule 5).

**Caveats:**

- Limits vary between requests to the same provider (Pocket routes each request to a different backend), so the code never relies on a fixed chunk size.
- Public endpoints have no SLA, and limits can change without notice. That's why there are two providers, Blockscout as a log fallback, and clear "data as of" display when both fail.
- These results come from one sandbox IP, so they say nothing about long-term uptime. Re-run the same probe from a preview Worker before the cut-over (build step 6), and log per-provider failures in `sync_state.last_error`.
- If a provider tightens its limits, swap the URL in `RPC_URLS` (a config var, no code change). BlockPI and MEV Blocker are tested alternates.

---

## 13. How we query the chain

These rules are derived from the measurements in §2 and §12, and from a survey of light clients and indexer practice (2026-12-01).

### Rules

| # | Rule | Why |
|---|---|---|
| 1 | **Use events to enumerate, getters for current values, and on-chain totals to cross-check.** | Proposal ids, members, permissions and holders can't be listed through getters (`proposalCount()` reverts, and address lists aren't enumerable). Current values (lifecycle flags, tallies) come from getters. Event-derived sets are checked every run against `addresslistLength()`, `totalSupply()`, `getVotes()` and `hasPermission()`. This catches dropped or extra events with no extra request. |
| 2 | **Use one filter for everything:** the watched contract addresses plus a topic0 OR-list of exactly the events we decode, from the cursor up to the finalized block. | One `eth_getLogs` call per range. Unknown events are ignored, except `Upgraded`, which is in the list and flags the plugin. |
| 3 | **Pin every run to a block:** fetch `F = finalized` first, then read everything at `F` by number. | Logs and state reads then describe the same chain state. Below `F` there are no reorgs, so there is no reorg logic. |
| 4 | **Chunk adaptively:** start with the whole range, halve on range errors, grow back after successes. | Limits differ between backends of the same provider (Pocket: 10k on one request, 1k on the next; PublicNode's history cutoff moves). |
| 5 | **Fetch logs from two providers and require identical sets.** | Nodes have been documented silently dropping logs. The second provider costs one request per run. |
| 6 | **Store logs raw,** keyed by `(blockHash, logIndex)`, along with the decoded form. | Writes are idempotent, and anyone can re-verify the raw data without trusting our ABI decoding. |
| 7 | **Archive only event-provable facts.** The tally is summed from `VoteCast.votingPower` or counted from `Approved`; execution comes from `ProposalExecuted`. | Public RPCs can't prove historical state (`eth_getProof` works only at `latest`), but they can prove historical events through the receipts root. Getter reads are kept only as a consistency check. |
| 8 | **Prove each settled block with its receipts root:** rebuild the receipt trie from `eth_getBlockReceipts` and compare it with the header's `receiptsRoot`. | Tested and working on both providers. It proves the event is genuine and that the block's event list is complete. The same code runs in the browser validator. |
| 9 | **Anchor block hashes by agreement:** the header must match from at least two independent sources (two RPCs, or RPC + Blockscout, or the reader's wallet). | This is trust-minimised and costs nothing. Fully trustless anchoring needs a light client (below). |
| 10 | **Pin ABIs to the installed build:** read `implementation()`, look it up in the artifacts-hub address book, and use that version's ABI folder at a pinned commit. Re-check on `Upgraded`. | The latest ABI isn't always the installed one. Our plugins are Multisig 1.3 and TokenVoting 1.5. |
| 11 | **Batch and multicall:** JSON-RPC batching, and Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`) with `allowFailure`. | One HTTP request carries all the getter reads of a run. |

Considered and **not used**:

- deployless "lens" contracts via `eth_call` state override (both providers support them, but Multicall3 already covers our reads);
- `eth_getProof` (historical proofs aren't available on public RPCs);
- logs-bloom absence proofs (only useful with a verified header chain, which is a light client's job).

### Light clients for trust-minimised validation (survey)

| Client | Fit for us |
|---|---|
| **Colibri** (`@corpus-core/colibri-stateless` 3.2.1) | Best fit for an optional "fully trustless" browser mode. It exposes an EIP-1193 provider, so viem uses it via `custom()`. It verifies receipts, logs (including a range-completeness proof) and `eth_call`, and covers **historical** blocks through beacon `historical_summaries`. Costs: a 1.45 MB WASM, and a dependency on a prover service (`mainnet.colibri-proof.tech`, or self-hosted). The prover isn't trusted, but it must be up. Gap: `logIndex` is not yet verified. |
| **Helios** (`@a16z/helios` 0.12.1) | Not suitable. It verifies only about the last 8,191 blocks (~27 h), logs are checked for soundness but not completeness, it needs `eth_getProof` behind the head (unavailable on our RPCs), and it ships a 3.6 MB bundle that probably won't load in Workers. |
| **Lodestar prover** (1.43.0) | Not suitable. `eth_getLogs` and receipts aren't verified yet, and it covers only about the last 32 blocks. |
| Nimbus verified proxy, Kevlar, Portal | No usable JS client. |

**Decision:**

- **v1:** rules 1–11, so validation is trust-minimised: the receipts-root proof, header agreement between independent sources, and on-chain total cross-checks.
- **Later, in the browser validator only:** Colibri as an opt-in "trustless" mode.
- The server doesn't need a light client: it publishes evidence, and readers are the ones who shouldn't have to trust it.

Full survey and sources: `governance-site/.docs/research/chain-queries.md`.

