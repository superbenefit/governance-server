# SuperBenefit Governance: System Plan

Status: **proposal**, 2026-12-02. This is the single plan for the governance site rebuild and its backend.

Research behind it is in `superbenefit/governance-site/.docs/research/`:

- `aragon-tooling.md`: Aragon's UI kit, templates and APIs
- `sb-dao-onchain.md`: our DAO's on-chain structure
- `rpc-providers.md`: the public RPC survey
- `chain-queries.md`: query techniques

---

## 1. Goal

A public site that shows SuperBenefit's governance: its **structure**, **members** and **proposals** (Aragon, plus the retired Snapshot space), alongside the existing agreements and policies.

- It is served from **our own copy** of the data, so outside failures only make data older.
- Every on-chain fact is **provable**: readers can check it against Ethereum themselves.
- An interactive UI (voting, proposing) comes later. This plan only avoids blocking it.

### Requirements

| | Requirement |
|---|---|
| F1 | Structure: governance bodies, their rules, and who can do what. |
| F2 | Members of each body (token holders, signers, admins), with ENS names. |
| F3 | Proposals with votes and actions, from Aragon and the legacy Snapshot space. |
| F4 | **Active** proposals are shown as provisional; **settled** proposals as an immutable archive. |
| F5 | Every on-chain record shows its evidence (contract, block, tx, log) with Blockscout and Etherscan links. |
| F6 | Readers can validate records against the chain in their browser. |
| F7 | Agreements and policies (already served from the site's git submodule). |
| Q1 | Self-owned store: outside failures never stop serving, and data age is always shown. |
| Q2 | Correct and complete, and checkably so. |
| Q3 | Minimal upstream traffic, with a bound that request volume can't raise. |
| Q4 | Secure: read-only public surface, validated input, no secrets in v1. |
| Q5 | Minimal: fewest components, tables and dependencies. |
| Q6 | No dependency on Aragon's API, Cloudflare Web3 gateways or light clients. |

**Freshness:**

- New proposals, structure and members: within **12 h**.
- Active proposal tallies: about **1 min** while viewed.
- Settled data never changes.

---

## 2. Architecture

```
 Ethereum (PublicNode + Pocket) · Blockscout · IPFS        Snapshot (imported once)
        │
        │  SYNC A  sources → server   (ledger/: the only code that calls out, the only writer)
        │    A1 discovery       every 12 h          new proposals, structure, members, settlements
        │    A2 active watch    on view, ≤ 1/min    tallies and state of active proposals only
        ▼
 governance-server   Hono on Workers + D1 (governance-db)    read-only /v1 API
        │
        │  SYNC B  server → site   (pull via service binding, edge-cached per data class)
        ▼
 governance-site     Astro 7 + Starlight on Workers          docs static from the submodule
        │
        └─ reader's browser: validator calls PublicNode / Pocket / Blockscout / own wallet directly
```

Two Workers and one D1 database. No KV, R2, queues or workflows: the whole dataset is kilobytes.

---

## 3. Data

### Classes

| Class | Changes | Written by | Site cache |
|---|---|---|---|
| Structure (bodies, settings, permissions) | rarely | A1 | 1 h |
| Members (holders, signers, admins, names) | rarely | A1 | 1 h |
| Active proposals | while voting is open | A2 (and A1) | 60 s |
| Settled proposals | never | A1/A2 at settlement | 1 day, `immutable` |
| Snapshot proposals | never | one-time import | 1 day, `immutable` |

### Proposal lifecycle

These rules are taken from the verified source of our installed implementations (Blockscout-verified, read 2026-12-02). Contract getters decide state; our dates and maths only explain it. `t(F)` is the timestamp of the finalized block `F`.

| Plugin (installed build) | Contract behaviour | Settled when |
|---|---|---|
| **Admin 1.2** (clone of `0xdB3c…6A1c`) | `executeProposal` runs the actions and then emits `ProposalCreated` and `ProposalExecuted` in the same transaction. If the actions fail, the transaction reverts (unless `allowFailureMap` permits it). | immediately, once its block is ≤ `F` |
| **Multisig 1.3** (`0x517B…4371`) | Approvals are accepted while `!executed && startDate ≤ t ≤ endDate`, once per approver. They only increase (there is no revoke), and each emits `Approved`. Execution requires the same window plus `approvals ≥ minApprovals`. | `executed`, or `t(F) > endDate` |
| **TokenVoting 1.5** (`0x29C8…5057`) | Votes are accepted while `!executed && startDate ≤ t < endDate`. In Standard and VoteReplacement modes, execution is allowed only after `endDate`. EarlyExecution mode may execute earlier once early support is mathematically certain. Execution has **no expiry**. After `endDate` the outcome is fixed: the tally is frozen, and `totalVotingPower(snapshot)` and `minApprovalPower` are stored per proposal. | `executed`, or `t(F) ≥ endDate && !hasSucceeded` (at `F`) |
| Unknown plugin, or `Upgraded` seen | n/a | never automatically; flagged for review |

Consequences:

- **A passed but unexecuted token vote stays active forever** and is shown as "Passed: awaiting execution". Anyone with permission can still execute it. A1 re-reads it twice a day, and A2 refreshes it when viewed.
- **`canExecute` is never used to decide state.** On Admin it returns `true` even for executed proposals. It's displayed as "Executable now" only.

### Schema (D1 `governance-db`, one migration)

| Table | Contents |
|---|---|
| `sync_state` | one row: `cursor_block`, `cursor_hash`, `synced_at`, `last_error`, `active_lease_until` |
| `contracts` | `address`, `kind`, `abi_version`, `body_slug`, `name`, `process_key`, `metadata_cid`, `settings` (JSON), `installed_block`, `flagged` |
| `events` | finalized logs stored **raw** (`block`, `block_hash`, `tx`, `tx_index`, `log_index`, `address`, `topics`, `data`) plus decoded `name` and `args`. PK `(block_hash, log_index)`. |
| `proposals` | `source`, `plugin`, `proposal_id`, `number`, `slug`, `metadata` (JSON), `metadata_cid`, `stage` (active/settled), `observation` (JSON), `observed_block`, `observed_at`, `record` (JSON), `record_hash`, `proven_at`, `validated_at` |
| `members` | `body_slug`, `address`, `role`, `weight`, `since_block` |
| `permissions` | `where_addr`, `who_addr`, `permission_id`, `condition_addr`, `granted_block` |
| `names` | `address`, `ens`, `resolved_at` |

Votes and approvals are rows in `events`. `members` and `permissions` are projections of `events`.

---

## 4. Sync A: sources → server

### 4.1 Query rules

1. **Use events to enumerate, getters for current values, and on-chain totals to cross-check.**
   - The chain can't list proposals (`proposalCount()` reverts), signers or holders, so those come from events.
   - Current lifecycle flags and tallies come from getters.
   - Every A1 run checks our projections against the chain's own answers:
     - `addresslistLength()` per multisig
     - `totalSupply()` and `getVotes(holder)` on the token
     - `hasPermission()` for each unconditioned permission
2. **Use one log filter:** the watched contract addresses plus a topic0 OR-list of the events we decode (including `Upgraded`), from the cursor to the pinned block.
3. **Pin each run to one finalized block `F`**, and make every read in the run at `F`. There are no reorgs below `F`, so there is no reorg logic.
4. **Chunk adaptively.** Halve the range on a range error, grow it back after successes. Limits vary per request, even within one provider.
5. **Fetch logs from two independent providers and require identical `(blockHash, logIndex)` sets.** Nodes are known to drop logs silently. `RPC_URLS` is an ordered list (PublicNode, Pocket, then the tested alternates BlockPI and MEV Blocker), and any two distinct providers that answer can form the pair. On a mismatch, apply nothing and retry next run.
6. **Build archived facts from events only:**
   - **TokenVoting tally:** for each voter, take their latest `VoteCast` and add its `votingPower` to its option. This is exact in all three modes. Every tally change goes through one function, `_vote`, which subtracts the voter's previous option and adds the new one using the same `getPastVotes(voter, snapshot)` value that it emits in `VoteCast`. Replacement can only happen in VoteReplacement mode.
   - **Multisig approvals:** the number of `Approved` events (one per approver, never revoked).
   - **Execution:** `ProposalExecuted`, plus the DAO's `Executed` event for that proposal (`callId` = proposal id), whose `failureMap` records which actions failed.
   - Getter reads at `F` must agree with the event-derived values, or the proposal doesn't settle.
7. **Prove each settled block** by rebuilding its receipts root from `eth_getBlockReceipts` and matching the header, with the header hash agreed by both providers.
8. **Pin ABIs to the installed build.** Read `implementation()`, look it up in the `aragon/artifacts-hub` address book (pinned commit), and re-check on `Upgraded`. Installed: Multisig 1.3 (`implementation()` → `0x517B…4371`), TokenVoting 1.5 (`0x29C8…5057`), and Admin 1.2. Admin is an EIP-1167 clone; its target `0xdB3c…6A1c` is read from the 45-byte proxy bytecode and matched in the address book.
9. **Batch everything:** JSON-RPC batching, plus Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`) with `allowFailure`.

### 4.2 A1 discovery, every 12 h (cron `17 */12 * * *`)

1. Get `F` (the finalized header) from the primary provider.
2. Send one batch to the primary provider:
   - `eth_getLogs(cursor+1 → F)`
   - a Multicall3 at `F` with the lifecycle reads for active proposals and the cross-check totals
3. Send the same `eth_getLogs` to the secondary provider and compare the two results (rule 5).
4. Apply the events in order:
   - new proposals (queue their metadata CIDs)
   - permissions: a plugin newly granted EXECUTE is added to the watch list and backfilled from its install block
   - members, settings, metadata
   - `Upgraded`: flag the plugin
5. Compare the projections with the cross-check totals. On any mismatch, fail the run without advancing the cursor.
6. Settle whatever now qualifies (§4.4).
7. Fetch pending IPFS metadata (hash-verified), resolve new ENS names (one multicall), and retry any pending proofs or validations.
8. Advance the cursor to `F` (number + hash) and record `synced_at` and `last_error`.

### 4.3 A2 active watch (on view, at most once a minute)

- A request touching an active proposal whose `observed_at` is older than 60 s starts `refreshActive()` in the background and returns the current data immediately.
- `refreshActive()` is single-flight (a D1 lease). It sends one batch: Multicall3 at `latest` (the displayed observation) and at `finalized` (the settlement check), covering all active proposals.
- No active proposals, or nobody viewing one, means no calls.
- A2 never looks for new proposals.

### 4.4 Settlement

When a proposal meets the lifecycle rule at a finalized block:

1. Build the record from its events (rule 6), and check it against the getter reads.
2. **Prove** each block holding one of its events (rule 7). Set `proven_at`.
3. **Hash** the record with RFC 8785 (JCS) + SHA-256.
4. **Check completeness against Blockscout:** the plugin's `ProposalCreated` list on Blockscout must equal ours. Set `validated_at`.
5. The record is written once and never updated. Steps that can't run (a source is down) stay pending and are retried by the next A1 run.

### 4.5 Other sources

| Source | Use |
|---|---|
| IPFS (Pinata gateways) | Proposal and plugin metadata. Each CID is fetched once and verified against its hash, so any gateway is safe. |
| ENS (Universal Resolver via the same RPCs) | Names for new member addresses, refreshed after 7 days, batched. |
| Snapshot GraphQL | **One-time import** of the retired space: proposals, votes, and their IPFS receipt CIDs (hash-verified). Labelled "Legacy (off-chain)". |
| Aragon API | **Not used.** Body names come from `getMetadata()` + IPFS (Admin's from config), numbering is derived, and actions are decoded with ABIs. |

### 4.6 Call budget

| Activity | Requests |
|---|---|
| A1 | 2 runs/day × 3 (header, primary batch, secondary logs) |
| Settlement | about 4 per proven block (header + receipts on both providers) + 1 Blockscout |
| IPFS | 1 per new CID, ever |
| A2 | at most 1/min, only while an active proposal is being viewed |
| Snapshot | once |

Request volume can't raise these numbers: A1 is scheduled, and A2 is single-flight with a 60 s floor.

---

## 5. Sync B: server → site

The site pulls through a **service binding** (Worker to Worker, no public hop). There are no rebuilds or deploy hooks for data changes.

**Caching mechanism: Cloudflare Workers Cache** (`"cache": { "enabled": true }` in both Workers' Wrangler config; Wrangler ≥ 4.69).

- It caches each Worker's responses according to their `Cache-Control` header, including `stale-while-revalidate` (asynchronous) and `stale-if-error`.
- It also applies to service-binding `fetch()` calls, so the server's API responses to the site are cached too.
- **One middleware per Worker** maps route → data class → `Cache-Control`.
- Astro's own route-cache provider for Cloudflare is not used: it is experimental in Astro 7, and its options can't express `stale-if-error`.

| Page | Cache |
|---|---|
| `/governance`, `/governance/[body]`, `/members`, `/members/[address]` | `public, max-age=3600, stale-while-revalidate=600, stale-if-error=604800` |
| `/proposals` | same as above; active rows show their "as of" time |
| `/proposals/[slug]`, active | `public, max-age=60, stale-while-revalidate=60, stale-if-error=86400`; a miss may trigger A2 |
| `/proposals/[slug]`, settled or Snapshot | `public, max-age=86400, stale-if-error=2592000, immutable` |
| `/governance/ledger` | `public, max-age=300, stale-if-error=86400` |
| server `/v1/*` | the same class-based values, so the two caches line up |

Docs pages (agreements, policies) are static, from the submodule.

Worst-case lag:

- A new proposal reaches the site within about 13 h (the 12 h A1 interval plus the 1 h cache).
- An active tally is at most about 2 min old while viewed (60 s cache plus the 60 s A2 floor).

---

## 6. Trust model and validation

There is **no light client.** Trust rests on three things that are cheap and sufficient for finalized governance data:

1. **Cryptographic proofs of events.** The receipts root ties every archived event, and the completeness of its block's event list, to the block header.
2. **Header agreement between independent sources.** Two RPC operators, plus Blockscout, plus optionally the reader's own wallet node. Forging a record would take all of them colluding on a finalized block.
3. **On-chain totals.** These catch missing or extra events in the member, holder and permission sets, and Blockscout's log list catches missing proposals.

**Server-side checks** (§4): dual-provider logs every run, the totals cross-check every run, a receipts-root proof and a Blockscout completeness check at settlement.

**Reader-side validator** (site, loaded on click). Two sources are pre-selected (PublicNode and Pocket; both allow browser requests and serve receipts); the reader can add Blockscout (headers only) or their wallet.

- **Settled record:** for each evidence block,
  1. fetch the header by hash from every source and require agreement;
  2. rebuild the receipts root from `eth_getBlockReceipts` and match it to the header;
  3. find each event by `logIndex`, decode it and compare it with the page;
  4. then recompute the tally and the JCS + SHA-256 record hash.
- **Active record:** read `getProposal` / `canExecute` at `latest` and compare (provisional by definition).
- **Completeness:** compare the plugin's `ProposalCreated` list on Blockscout with the site's list.
- **IPFS:** hash the fetched bytes and compare them with the CID.

The server and the validator share the proof code (`@ethereumjs/mpt` + `@ethereumjs/rlp` + viem). Results stay in the browser.

---

## 7. API (`governance-server`, read-only)

| Route | Returns |
|---|---|
| `GET /v1/dao` | identity, bodies (rules, settings), permissions |
| `GET /v1/proposals?body=&stage=&source=&cursor=` | list, ≤50 per page |
| `GET /v1/proposals/{slug}` | proposal, votes, actions, evidence, `record_hash`, proof and validation state |
| `GET /v1/members?body=` · `GET /v1/members/{address}` | members, memberships, votes cast |
| `GET /v1/status` | cursor, `synced_at`, `last_error`, pending proofs and validations |
| `GET /v1/openapi.json` | generated from the route schemas |

Every response includes `dataAsOf`. Active proposals add `observedAt` and `observedBlock`.

**Code layout:**

- `app.ts` and `routes.ts`: Hono, Zod-validated params, reads only
- `db/read.ts` and `db/write.ts`
- `ledger/`:
  - `config`, `rpc`
  - `discover` (A1), `active` (A2)
  - `apply`, `lifecycle`, `settle`, `proof`
  - `ipfs`, `snapshot`

**Dependencies:** `hono`, `zod`, `@hono/zod-openapi`, `viem`, an RFC 8785 implementation, `@ethereumjs/mpt`, `@ethereumjs/rlp`.

## 8. Security

- **Surface:** `GET`/`HEAD` only. No writes, webhooks, internal routes or auth in v1.
- **Input:** Zod on every parameter. Addresses are checked with `isAddress` and checksum-normalised; slugs match a pattern; page size is capped.
- **Bounded cost:** handlers read D1 only. The only upstream work a request can cause is A2 (single-flight, 60 s floor, active proposals only).
- **Outbound calls:** a timeout and a size cap on every call. Every response is Zod-validated before use.
- **Headers:** `hono/secure-headers` with CSP `default-src 'none'`; CORS `*` without credentials; `Cache-Control` per data class.
- **Abuse:** a coarse per-IP Workers rate limit.
- **Errors:** a single JSON error envelope; upstream errors and stack traces are never echoed.
- **Content:** the API returns markdown only, and the site renders it with a sanitising renderer.
- **Secrets:** none. RPC URLs are config (`RPC_URLS`); a keyed provider can be added later as a secret without code changes.
- **Supply chain:** lockfile committed, ABIs vendored at a pinned commit, minimal dependencies.

## 9. Site (`governance-site`)

- **Rebuild on Astro 7 + Starlight + `@astrojs/cloudflare`.**
  - Keep: the submodule, the domains, and the design tokens if wanted.
  - Drop: the Snapshot loader, the custom sidebar and page frame, and the debug pages.
- **Pages:** `/governance`, `/governance/[body]`, `/proposals`, `/proposals/[slug]`, `/members`, `/members/[address]`, `/governance/ledger` (sync status + validator), plus the static docs.
- **Rendering:**
  - Active: "Live: as of block N, provisional".
  - Settled: "Archived", the record hash, and "Proven ✓ / Validated ✓" (or "pending").
- **Receipt panel** on every ledger record: contract, event, block, tx, log index, IPFS CID; links to Blockscout and Etherscan; "Download record" (JSON).
- **Components:** plain Astro components following gov-ui-kit's status vocabulary and voting breakdowns. gov-ui-kit itself is reconsidered with the interactive work.
- **License:** MIT.

## 10. Failure behaviour

| Failure | Effect |
|---|---|
| One RPC down | The next provider in `RPC_URLS` forms the pair for A1; A2 uses whichever provider answers. |
| Fewer than two RPCs answering | A1 doesn't apply anything; data ages and the site shows it. Nothing else changes. |
| Blockscout down | Settled records show "validation pending" until a later A1 run. |
| IPFS down | New proposals show "metadata pending", retried each A1 run. |
| Server or D1 down | Workers Cache serves the last good pages under `stale-if-error`: 7 days for structure and lists, 1 day for active proposals, 30 days for archived ones. Docs pages are static. |
| Our own bug | The totals cross-check, the provider comparison, receipts proofs and Blockscout completeness catch it; readers can run the same checks. |

## 11. Providers

| Role | Choice |
|---|---|
| Primary RPC | **PublicNode** (`ethereum-rpc.publicnode.com`): passed the full steady-state workload on both runs, fastest, no tracking, browser-enabled. Not for deep history. |
| Secondary RPC | **Pocket Network** (`eth.api.pocket.network`): passed everything including history, independent operator, browser-enabled. Its limits vary per request. |
| Backfill (one-time, about 208k blocks) | Pocket with adaptive chunking (a test took 23 calls, 17 s); Blockscout's log API as fallback. |
| Independent list and headers | Blockscout API v2 (keyless, CORS-enabled). |
| Tested alternates | BlockPI, MEV Blocker. |

The evidence is in `research/rpc-providers.md`. At cut-over, the same probe runs from a preview Worker as an **acceptance gate**. The rule is already decided: a provider that fails there is replaced by the next tested alternate in `RPC_URLS` (BlockPI, then MEV Blocker), with no design change.

## 12. Not in v1

- Hats roles
- MCP endpoint
- governance docs in the API
- DAOIP-2 views
- our own IPFS pinning
- interactive voting/proposing (later: writes go wallet → chain; a bounded `POST /v1/sync` and `sb-auth` sign-in are available if needed)

## 13. Build order

1. **Server core:**
   - the schema
   - `ledger/` rpc, discover, apply, lifecycle, active
   - the read routes
   - fixture tests (`test/fixtures/aragon/`) for every lifecycle row in §3, including Admin's `canExecute == true` after execution and tally reconstruction under vote replacement
   - backfill
   - a one-time comparison against Aragon's app
2. **Settlement:** proof, hash and Blockscout check, then settle the 4 executed admin proposals.
3. **Snapshot import.**
4. **Site rebuild:** pages, receipts and links.
5. **Browser validator.**
6. **Cut-over:** the provider acceptance gate (§11), then deploy over the old Workers.

## 14. Questions closed

| Question | Answer | Evidence |
|---|---|---|
| Admin ABI version | **Admin release 1, build 2** (`abi/admin/v1.2`) | `eth_getCode` on `0x2333…A6d2` returns a 45-byte EIP-1167 clone pointing to `0xdB3c40bb17e9AD1f51178AF5A66eF32d19176A1c`, listed in the artifacts-hub mainnet address book as admin 1.2 (current). |
| Does Multisig execution expire? | **Yes**, at `endDate`. | `Multisig._canExecute` requires `_isProposalOpen` = `!executed && startDate ≤ now ≤ endDate`. |
| Does TokenVoting execution expire? | **No.** | `MajorityVotingBase._canExecute` has no upper time bound; after close it depends only on `_hasSucceeded(closed)`, which uses frozen values. |
| Does the event-derived TokenVoting tally match the contract? | **Yes, exactly, in all modes**, using the latest `VoteCast` per voter. | `TokenVoting._vote` is the only writer of `tally`. It subtracts the voter's previous option and adds the new one with the same `getPastVotes(voter, snapshot)` value it emits; re-voting is allowed only in VoteReplacement mode. |
| Can multisig approvals be withdrawn? | **No.** | `approve()` only does `approvals += 1`; the contract has no revoke function. |
| How is site caching implemented? | **Workers Cache with `Cache-Control` per data class** (§5) | Cloudflare docs: Workers Cache honours `stale-while-revalidate` / `stale-if-error` and covers service-binding calls. Astro 7's `cacheCloudflare()` is experimental and lacks `stale-if-error`. |

Sources: Blockscout-verified source code of the three installed implementations, `aragon/artifacts-hub` at commit `8973f71`, and Cloudflare Workers Cache docs.

## 15. Decisions recorded

| Decision | Value |
|---|---|
| Snapshot | retired; import once |
| Discovery interval | 12 h |
| RPCs | PublicNode (primary) and Pocket (secondary), keyless |
| Light client | none; trust model in §6 |
| Aragon API | not used |
| Workers / databases | 2 / 1 |
| Site license | MIT |
| Admin / Multisig / TokenVoting ABIs | 1.2 / 1.3 / 1.5, from artifacts-hub at `8973f71` |
| Site and API caching | Workers Cache, `Cache-Control` per data class |
| Provider fallback | next tested alternate in `RPC_URLS` |
