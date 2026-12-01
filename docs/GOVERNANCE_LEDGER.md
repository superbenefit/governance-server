# Governance Ledger: Data Integrity as a Separate Concern

Status: **design**, revised 2026-12-01. This replaces the earlier `DATA_INGESTION.md` and §2 of `HONO_BACKEND_PLAN.md`.

## 0. Summary

Governance data has two very different kinds of record, so they get **two rulesets**:

| | **Live** (open proposals) | **Archive** (settled proposals) |
|---|---|---|
| Can it change? | Yes: votes, approvals, execution | **No.** It's a finalized, immutable history |
| Source of truth | Contract state at `latest`, read as needed | A finalized snapshot, frozen once |
| Guarantee shown | "Observed at block N: provisional" | "Validated against Ethereum: immutable" |
| Ongoing network cost | Only while open, and only when something happens or someone is looking | **None** after settlement |
| Ongoing work | Track events, refresh tallies, detect settlement | Local integrity checks; on-demand validation |

The ledger work (ingest, classify, validate, archive) runs in its own Worker, **`governance-ledger`**. It owns its own D1 database, holds all the RPC and IPFS credentials, and does nothing else. The public API Worker (`governance-server`) has no chain credentials and reads ledger data only through a service binding.

The **governance site ships validation tools**. Anyone can re-check a record against on-chain data from their browser, and get Blockscout and Etherscan links to inspect the ledger themselves.

**We never compute governance outcomes from our own clock or assumptions.** Whether a proposal is open, passed, executable, executed or dead is **read from the contract**. Early execution, vote replacement, multisig deadlines and plugin-version differences are all handled by asking the contract, not by modelling it.

---

## 1. Current state

| Component | State (checked 2026-12-01) |
|---|---|
| D1 `governance-db` (`85babf79…`) | Exists, **empty** (no migration ever applied) |
| Cloudflare Web3 (Ethereum/IPFS) gateways | **Not available.** Closed to new sign-ups. The account has no Web3 hostnames, and none of its 125 account or 96 zone entitlements relate to Web3, IPFS or Ethereum. (Billing endpoints returned 403 for this token.) |
| Blockscout `eth.blockscout.com/api/v2` | **Works keyless**: `access-control-allow-origin: *`, `x-ratelimit-limit: 180` per window (~1 min). It returns decoded logs per address with full history (50 per page, cursor pagination). Verified for the DAO, multisig, token-voting and SPRB addresses. |

---

## 2. Lifecycle: from the contract, not from our clock

### 2.1 Facts we read

The exact getters depend on plugin version, so confirm them against the pinned `aragon/artifacts-hub` ABIs for each installed build.

- **TokenVoting:** `getProposal(id)` returns `open`, `executed`, parameters (voting mode, support threshold, start/end, snapshot block, min voting power), the tally and the actions. Also `canExecute(id)`, and `hasSucceeded(id)` where the IProposal version exposes it.
- **Multisig:** `getProposal(id)` returns `executed`, `approvals`, parameters (min approvals, snapshot block, start/end) and the actions. Also `canExecute(id)` and `hasSucceeded(id)` if exposed.
- **Admin:** proposals execute in the creating transaction (`ProposalCreated` and `ProposalExecuted` arrive in the same tx). Verify this from the events, not from the plugin type.
- **Events:** `ProposalCreated`, `VoteCast`, `Approved`, `ProposalExecuted`, settings and membership events.

### 2.2 Classification (re-evaluated whenever a proposal is touched)

| Class | Contract-reported condition | Example |
|---|---|---|
| `live:open` | The contract says votes or approvals can still be cast (`open == true`, or within the contract's own start/end for plugins without `open`) | A normal running vote |
| `live:awaiting_execution` | Voting is closed, it is not executed, and the contract says it can **still** be executed (`canExecute == true`, or succeeded with no expiry) | A passed token vote nobody has executed yet. It is **not** archived, because its state can still change. |
| `settled:executed` | `executed == true` (the `ProposalExecuted` event exists), **and** that block is finalized | An early-executed token vote, a multisig that reached threshold, an admin action |
| `settled:not_executed` | The contract can no longer change the outcome: voting is closed, `canExecute == false`, and no future path to execution exists (e.g. a multisig past its end date; a token vote that failed). This is confirmed at a finalized block. | Failed or expired proposals |

Rules:

- **Promotion to archive only happens at a finalized block.** Live records may be built from non-final data.
- **If a rule can't be decided** (an unknown plugin version, or a missing getter), the proposal stays `live:*`. Staying live costs a few reads; archiving wrongly costs correctness.
- Status labels shown to users (`passed`, `rejected`, `expired` …) are derived from contract-reported success and execution flags, never from our own threshold arithmetic. Our arithmetic is only used to *explain* a result ("62% support vs 50% threshold"), and the validator checks that explanation against the contract.

---

## 3. Architecture

```
                    ┌──────────────────────── governance-ledger (Worker) ────────────────────────┐
 RPC provider A ───►│ tail scan ─► classify ─► live store ──(settles at finalized)──► archive     │
 RPC provider B ───►│    ▲                         │                                   (immutable)│
 Blockscout ───────►│    │            live refresh (events / viewers)           validate once     │
 IPFS gateways ────►│ IPFS archiver ─► R2 (CID-verified)                         integrity checks │
 Aragon API ───────►│ enrichment (labels only)            D1: governance-ledger (own database)   │
                    └───────────────▲─────────────────────────────────────────────────────────────┘
                                    │ service binding (RPC methods, no HTTP)
                    ┌───────────────┴──────────── governance-server (Worker) ────────────────────┐
                    │ public /v1 API, MCP, auth, security, edge cache; no chain credentials      │
                    └───────────────▲─────────────────────────────────────────────────────────────┘
                                    │ build-time fetch + service binding
                              governance-site (static + validation tools)
```

Why a separate Worker:

- **Isolation.** Credentials and write access live only in the ledger Worker. The public-facing Worker can't leak RPC keys or corrupt the ledger, even if compromised.
- **Its own D1 database** (`governance-ledger`). The existing `governance-db` stays with the server for documents, docs-sync and API-side data. D1 bindings are whole-database, so separate databases are the only real permission boundary.
- **A streamlined surface.** RPC methods such as `listProposals(filter)`, `getProposal(slug)`, `getReceipt(slug)`, `listBodies()`, `listMembers(filter)`, `ledgerStatus()` and `requestLiveRefresh(id)`. The ledger has no public HTTP routes, apart from an optional `/health`.

---

## 4. Ingestion: the tail scan

**One HTTP request per run.** It is a JSON-RPC batch to provider A:

```
[ eth_getBlockByNumber("finalized", false),
  eth_getBlockByNumber("latest", false),
  eth_getLogs({ address: [DAO, admin, gcp, cell, sbp, SPRB], fromBlock: finalizedCursor + 1, toBlock: "latest" }) ]
```

- Logs at or below the returned `finalized.number` are **confirmed**. The `coverage` cursor advances to exactly that number, so coverage only ever claims finalized, gap-free ranges.
- Logs above it are **provisional**. They update live records only, and are re-fetched on the next run because the cursor didn't pass them. A reorged-out log therefore disappears on its own. There's no rollback logic.
- If the heads moved between calls inside the batch, that's harmless: the cursor only advances to the finalized number we were told, and the overlap is re-read next run (writes are idempotent on `txHash:logIndex`).
- The range is about 64–130 blocks (the finality lag plus the interval), which is within keyed providers' limits. Backfill (first run or recovery) chunks by the provider's limit.

**Cadence:**

- every 10 min (cron) by default
- every 5 min while any `live:*` proposal exists
- every 30 min when there are none

About 48–288 batches/day, each doing useful work. There are no "has anything changed?" probes.

**After the scan:**

- New `ProposalCreated` → create a live record, enqueue the IPFS fetch for its metadata CID, and request Aragon enrichment once.
- `VoteCast`, `Approved` or `ProposalExecuted` touching a live proposal → one multicall (`getProposal` + `canExecute` for the touched ids) at `latest`, then reclassify.
- Live proposals whose classification may have changed *without* an event (e.g. a voting window closing) are re-read at most once per scan, in the same multicall. They are only included when the contract-reported end time has passed by the block timestamp we just received. No reads happen for proposals nothing could have changed.

---

## 5. Live ruleset

- **Data:** the latest contract-reported tally, flags and parameters, stored with `observed_block`, `observed_block_hash` and `observed_at`. Every vote and approval event is kept, marked confirmed or provisional.
- **Refresh triggers** (nothing else):
  1. a relevant event in the tail scan
  2. a page view: the API serves the cached record and, if it's older than 60 s, asks the ledger to refresh in the background. This is single-flight and limited to once per minute per proposal.
  3. a possible time-based transition (see §4)
- **Display:**
  - a *Live* badge and "as of block N, M sec ago"
  - the voting window as reported by the contract
  - an early-execution note when the plugin settings allow it
  - "provisional: may change until settled"
  - It never shows a "Validated" badge.
- **Degradation:** if providers are down, show the last observation with its age, and turn the badge amber after 30 min.

---

## 6. Archive ruleset

**Settlement** happens when a proposal reaches a `settled:*` class at a finalized block:

1. **Freeze a canonical record.** It contains:
   - the proposal fields
   - all votes or approvals (from confirmed events)
   - the final tally and flags (multicall at the finalized settlement block)
   - the actions (raw, plus decoded)
   - the metadata (IPFS bytes, CID-verified, already in R2)
   - the execution tx, if any
   - the evidence: block numbers, block hashes, tx hashes, log indexes, contract addresses, chain id
2. **Hash it.** `record_hash = sha256(canonical JSON)` (sorted keys, fixed number encoding).
3. **Validate it once against an independent source.** Blockscout's logs API for the proposal's plugin address must contain exactly the events we recorded (same tx hash, log index, topics and data). Provider B confirms the settlement block hash. On success, set `validated_at` and `validated_by`.
4. **Write it append-only.** Archive rows are never updated. If a later check finds an error (which can only be our bug, since the data is finalized), a **new version** is written with `supersedes`, a reason and a discrepancy entry. The old one stays visible.

**After settlement there are no network calls**, except:

- **Weekly completeness check:** Blockscout lists all logs for each of the 6 addresses (about 1–3 pages each). It compares the set of `ProposalCreated`, `ProposalExecuted`, vote and membership events with our archive and live stores. That is about 10 requests/week, and it is the "nothing is missing" proof.
- **Weekly local integrity check:** recompute `record_hash` for every archive row. No network.

**Snapshot (legacy)** proposals are archive-only (`origin='snapshot'`). They are imported once and validated by verifying each proposal's and vote's EIP-712 signature and its IPFS receipt hash. This proves authorship without trusting Snapshot's hub. It's a one-time job.

---

## 7. Provenance, enrichment and manual data

- **Aragon API:** enrichment only (decoded action labels; cross-check of numbering and counts).
  - Called once per new proposal and once a day.
  - Polled every 15 min only while provider A *and* B are failing, to keep listing new proposals as `unverified` live records during an RPC outage.
  - Its data goes in `aragon_enrichment` and never overwrites ledger fields.
- **IPFS:** each CID is fetched once, ever.
  - Gateway order: R2, then our dedicated Pinata gateway, then public Pinata gateways.
  - Bytes are verified against the CID (sha256 of the raw block equals the multihash), stored in R2 and re-pinned on our own pinning account.
- **Curated off-chain data** (descriptions, links to governance docs, notes) lives in `governance-db` on the server side, joined at read time. It is clearly labelled as editorial, not ledger, data.

---

## 8. Call budget

| Activity | Requests |
|---|---|
| Tail scan (1 batched HTTP request with 3 methods) | 48–288/day |
| Live refresh multicalls (events + viewers, only while proposals are live) | ~0–50/day typical |
| Settlement validation (provider B + Blockscout) | ~2–4 per settled proposal, once |
| Weekly completeness (Blockscout) | ~10/week |
| Archive | **0** after settlement |
| IPFS | 1 per new CID, ever |
| Aragon API | ~2–5/day (outage mode: 96/day max) |
| Snapshot | one-time import; then off, or daily if the space is still in use |
| ENS / Hats / GitHub | new addresses only + weekly refresh, batched / 1 per day / webhooks |

Politeness everywhere: per-provider token buckets, `Retry-After`, exponential backoff, circuit breakers, and no retries on 4xx.

---

## 9. Degradation matrix

| Failure | Live records | Archive | Site |
|---|---|---|---|
| Provider A down | Fail over to provider B (keyed) or keyless fallbacks | Unaffected | Unaffected |
| All RPC down | Frozen at the last observation, with an amber "stale" badge; Aragon API lists new proposals as `unverified` | Unaffected | Unaffected |
| Blockscout down | Unaffected | New settlements wait in `settled:pending_validation`, shown "Settled: validation pending"; weekly check is delayed | In-browser validation offers RPC or wallet sources instead |
| IPFS down | New proposals show "metadata pending" plus Aragon's title (unverified) | Unaffected (R2) | Unaffected |
| Aragon API down | Raw or ABI-decoded action labels | Unaffected | Unaffected |
| Ledger Worker down | API serves the last data from its edge/KV cache, marked stale | Same | Static pages unaffected |
| Server Worker down | n/a | n/a | Static pages unaffected; live islands show their fallback |

---

## 10. Providers

| Role | Choice | Notes |
|---|---|---|
| Provider A (tail scan, live reads) | Keyed RPC (e.g. Alchemy, Infura, QuickNode, Chainstack, dRPC) | One batched request per run; supports JSON-RPC batching and multicall |
| Provider B (failover + settlement block-hash check) | Keyed RPC from a different company | Rarely used |
| Independent validator | **Blockscout API v2** (keyless, CORS-enabled, open source) | Also used by the site's in-browser validation |
| Keyless fallbacks | MEV Blocker, BlockPI, Flashbots, publicnode (head reads) | Emergency only. llamarpc, merkle and ankr were inconclusive from the sandbox. |
| IPFS | R2 → dedicated Pinata gateway → public Pinata gateways; re-pin on our own account | `ipfs.io`, `dweb.link`, `w3s.link` refuse server-side fetches (provider-generated 429) |
| Not available | Cloudflare Web3 gateways; legacy `cloudflare-eth.com` / `cloudflare-ipfs.com` | See §1 |

Sandbox results are not authoritative for generic network failures. Before committing, run a probe from a preview deployment on Cloudflare's network.

---

## 11. Implementation checklist

- [ ] New Worker `governance-ledger`, with a new D1 `governance-ledger`, an R2 prefix `ipfs/`, and KV for buckets and breakers
- [ ] Migrations:
  - `coverage`, `events` (confirmed/provisional), `live_proposals`
  - `archive_records` (append-only, `record_hash`, `supersedes`)
  - `bodies`, `memberships`, `permissions`, `token_holders`
  - `ipfs_objects`, `aragon_enrichment`, `discrepancies`, `runs`
- [ ] ABIs pinned from `aragon/artifacts-hub` for the installed plugin builds. Confirm the getters used in §2.1 exist for each build.
- [ ] Tail scan (§4), classifier (§2), live refresh (§5), settlement and archive (§6)
- [ ] Blockscout client (server); canonical JSON and `record_hash` library **shared with the site** (`@superbenefit/governance-ledger-schema`)
- [ ] Service-binding RPC surface; the server's `/v1` reads through it
- [ ] Probe from a preview deployment; choose providers A and B
- [ ] Tests:
  - fixture replay
  - lifecycle cases (early execution, vote replacement, passed-but-unexecuted, multisig expiry, admin same-tx execution)
  - reorg simulation for provisional logs
  - every row of the degradation matrix
