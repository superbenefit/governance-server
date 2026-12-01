# Data Ingestion and Verification

Status: **design**, revised 2026-12-01. This replaces §2 of `HONO_BACKEND_PLAN.md`.

## 0. The model in one paragraph

**D1 (`governance-db`) is our system of record.** Every page and API response is served from it, or from static builds and caches derived from it.

- **Ingestors** write records into D1 from whichever sources are working: the chain, Aragon's API, Snapshot, the governance repo, and manual admin entry.
- **A verifier** runs independently. It proves each on-chain record against Ethereum (*correct*) and proves that no on-chain event is missing from D1 (*complete*). It stores the evidence with each record so the site can display it.

If an external service fails, the effect is that **verification (or freshness) lags**, and the UI says so. Serving is never interrupted.

---

## 1. Current state

| Component | State (checked 2026-12-01) |
|---|---|
| D1 `governance-db` (`85babf79…`) | **Exists but is empty.** Only Cloudflare's internal `_cf_KV` table is present, so `migrations/0001_initial.sql` was never applied, and the docs-sync workflow has never written anything. |
| KV `GOVERNANCE_CACHE` | In use by the deployed Worker (Snapshot proposals). |
| R2 `superbenefit-governance` | Bound; contents not checked. |
| Cloudflare Web3 (Ethereum/IPFS) gateways | **Not available.** Cloudflare is not accepting new sign-ups. The account has no Web3 hostnames on any zone, and none of its 125 account or 96 zone entitlements relate to Web3, IPFS or Ethereum. (The billing/subscription endpoints returned 403 for this API token, so entitlements are the available evidence.) |

So yes: we use the existing D1 database. Its schema is extended below.

### How this differs from the earlier plan

The earlier plan already served only from D1/KV, so outages already meant stale data rather than a broken site. This revision fixes two gaps:

1. **Ingestion was coupled to the chain.** New proposals could *only* enter D1 through the chain indexer, so an RPC outage would also stop new data. Now any working source can ingest, and records from non-chain sources are marked `unverified` until the verifier confirms them.
2. **Verification wasn't first-class or visible.** Now every record carries its evidence (block, block hash, transaction, log index, providers that agreed), and dataset-level coverage proves completeness.

---

## 2. Degradation matrix

| Failure | What users see | What keeps working |
|---|---|---|
| **All RPC providers down** | Banner: "Verified through block N (2 h ago)". New items show an *Unverified* badge. | Everything is served. New proposals still arrive via the Aragon API (unverified). |
| **Aragon API down or retired** | Nothing, or slightly less friendly action labels | Chain ingestion and verification. |
| **IPFS gateways down** | New proposals show "metadata pending", or Aragon's title marked unverified | Archived metadata (R2) for everything seen before. |
| **Snapshot down** | Nothing | Snapshot is a closed archive and already in D1. |
| **D1 unavailable** | Static site unaffected. Server API serves the last-good JSON export from R2/KV (`X-Data-Stale: true`). | Static pages and the export. |
| **governance-server down** | Static site unaffected; live islands show their fallback | Everything static. |
| **Site build fails** | Previous deployment keeps serving | Everything. |
| **D1 corrupted or bad write** | n/a | D1 Time Travel restore (30 days), plus a full rebuild from the chain. |

Rule: **no request path calls an external service.** Ingestion and verification run on cron and queues only.

---

## 3. Records, provenance and conflict rules

Every governance entity row (bodies, proposals, votes, memberships, permissions, token holders) carries:

```sql
origin               TEXT NOT NULL,  -- 'chain' | 'aragon' | 'snapshot' | 'repo' | 'manual'
verification_status  TEXT NOT NULL,  -- 'verified' | 'unverified' | 'mismatch' | 'not_applicable'
verified_block       INTEGER,        -- finalized block the record was checked at
verified_block_hash  TEXT,
verified_at          TEXT,
evidence_tx          TEXT,           -- tx hash of the creating event (on-chain records)
evidence_log_index   INTEGER,
evidence_providers   TEXT            -- JSON: ["cf-gateway","alchemy"] that agreed
```

Supporting tables:

| Table | Purpose |
|---|---|
| `observations` | Append-only log: `(source, entity, entity_id, payload_hash, payload, observed_at)`. The audit trail of what each source told us. |
| `coverage` | `(contract, from_block, to_block, to_block_hash, providers, scanned_at)`. Contiguous scanned ranges. **This is the completeness proof**: no gaps from the creation block to N means every event in that range is accounted for. |
| `verification_runs` | One row per run: head block, providers used, records checked, mismatches, ok. |
| `discrepancies` | `(entity, field, ours, chain, detected_at, resolved_at, resolution)` |

Conflict rules:

- **Fields that exist on-chain** (votes, tallies, thresholds, members, permissions, execution): **the chain wins.** The verifier corrects the D1 row, writes a `discrepancies` entry and sets the row to `verified`. Our database is the system of record *for serving*, but it must never contradict the chain silently. That is the point of verifying.
- **An `aragon` or `manual` record with no on-chain counterpart** after the finality window: set to `mismatch` and excluded from default views and counts. The admin UI or an alert surfaces it.
- **Off-chain-only data** (curated descriptions, doc links, Snapshot archive, body notes): `not_applicable` for chain checks. It has its own checks where possible (§5.3).

---

## 4. Ingestors (any of them may fail)

| Ingestor | Trigger | Writes |
|---|---|---|
| **Chain indexer** | cron tick every 5 min, adaptive (§8) | events at the `finalized` block. Records are born `verified`, because ingesting them *is* verifying them. |
| **Aragon API** (`app.aragon.org/api/backend/v2`) | per new on-chain proposal + daily; every 15 min only while the chain path is down (§8) | new proposals or metadata not yet seen, as `unverified`; decoded action labels into `aragon_enrichment` |
| **IPFS archiver** | queue, on new CID | verified bytes to R2 at `ipfs/<cid>`; titles and descriptions |
| **Snapshot** | daily (archive only) | legacy proposals and votes (`origin='snapshot'`) |
| **Governance repo** | GitHub webhook → Workflow | documents (existing pipeline) |
| **Manual** | members-tier admin route (later) | corrections and annotations, `unverified` until checked |

**Live overlay (not a record).** For active proposals, an on-demand read at `latest` goes into KV (`live:<id>`), refreshed at most once a minute and only when someone is viewing (§8). It is shown as "live, unconfirmed" next to the verified tally.

---

## 5. Verifier

### 5.1 Incremental (each cron tick that has new finalized blocks; see §8)

1. `head` = the finalized block from provider A. If it hasn't advanced past the cursor, stop (1 call). Provider B confirms the hash of any block that contained our events, and the cursor hourly. On disagreement, stop and alert.
2. Extend `coverage` from the last `to_block` to `head`. Fetch logs for the 6 contracts in chunks sized to the provider's limit.
3. **Completeness:** every decoded event must map to a D1 record. Create it if it's missing; if an `unverified` record already exists for it, promote it to `verified`.
4. **Correctness:** for each touched entity, multicall the authoritative getters (`getProposal`, settings, `isMember`, `getPastVotes` …) at `head`. Compare field by field and apply the conflict rules.
5. Write the `verification_runs` row and update `/v1/verification`.

### 5.2 Weekly (full rebuild)

Rescan from creation block 26,329,757 into shadow tables, diff against live tables, and record discrepancies. Our whole history is about 207k blocks, so this is cheap:

- about 21 calls at a 10k-block range
- about 42 calls at a 5k-block range

It catches anything incremental runs missed, and any code changes.

### 5.3 Off-chain verification (where possible)

- **IPFS:** recompute the CID from the bytes (sha256 of the raw block equals the CID multihash). Stored metadata is then provably the content the on-chain URI commits to.
- **Snapshot:** each proposal and vote is an EIP-712 message signed by its author, with an IPFS receipt. We can verify the signature and the receipt hash, proving it came from the author's address even though Snapshot itself is off-chain. Phase 2.
- **Governance docs:** content hash, plus the git commit SHA (already in the sync pipeline).

### 5.4 Trust model

- "Verified" means *at least two independent RPC providers returned the same block hash, and the record matches what the contracts report at that block*.
- `eth_getProof` (Merkle proofs against the block state root) would remove even that assumption. Most keyed providers support it, but it is overkill for our needs. Note it as an option, not a requirement.

---

## 6. Displaying verification

**API.** Every entity response includes:

```json
"verification": {
  "status": "verified",
  "block": 26536780,
  "blockHash": "0x…",
  "verifiedAt": "2026-12-01T17:40:00Z",
  "evidence": { "tx": "0x…", "logIndex": 12, "explorer": "https://etherscan.io/tx/0x…#eventlog" },
  "providers": ["alchemy", "infura"]
}
```

`GET /v1/verification` returns dataset status: head, coverage (gap-free yes/no), last run, open discrepancies, and per-source health.

**Site.**

- **Footer or banner:** "Governance data verified against Ethereum mainnet through block 26,536,780 (finalized, 6 min ago). No discrepancies." This turns amber when lag exceeds 1 h, and red on discrepancies.
- **Per-record badge:** *Verified* / *Unverified* / *Mismatch*. A popover shows block, tx and log links, plus the exact contract read to reproduce it (`getProposal(…)` on `0x05e7…6020`).
- **`/governance/verification` page:** coverage timeline, run history, discrepancy log, and the data sources with their current status.
- **Later:** a client-side **"Verify in my browser"** button that re-runs the check against the user's own wallet RPC or a public RPC, so readers don't need to trust us at all.

**Open data.** A nightly signed JSON export of the full dataset (to R2, publicly downloadable) doubles as the D1-outage fallback.

---

## 7. Ethereum and IPFS access options

### Note on sandbox testing

Probes ran from a sandbox behind an egress proxy and firewall. Generic network failures there are **inconclusive**. Only responses carrying a provider-generated error body count as evidence.

| Option | Status | Notes |
|---|---|---|
| Cloudflare Web3 Ethereum / IPFS gateways | **Not available**, and new sign-ups are closed | Not on this account (see §1). Excluded. |
| `cloudflare-eth.com`, `cloudflare-ipfs.com` (legacy public) | Deprecated per Cloudflare docs | Excluded. |
| Keyed providers (Alchemy, Infura, dRPC, QuickNode, Chainstack) | Not tested (need keys) | **Primary + verification partner: two from different companies.** Free tiers exceed our budget (§8) by orders of magnitude. Each supports JSON-RPC batching and `eth_getLogs` over at least several thousand blocks. |
| Etherscan API v2 (free key) | Not tested | Large log ranges, and an independent trust domain. Used only for the weekly full rebuild. |
| Keyless: MEV Blocker (10k-block logs), BlockPI (5k), Flashbots (~1k+), dRPC (100), 1rpc (50), publicnode (recent only) | Responded from the sandbox with provider-generated limits | Emergency fallbacks only, at the lowest priority. |
| Keyless: llamarpc, merkle, ankr | **Inconclusive** (generic failures from the sandbox) | Re-test from a Worker before relying on them. |
| IPFS: `ipfs.io`, `dweb.link`, `w3s.link` | 429 with a provider-generated "switching to service worker gateway only" message | Avoid for server-side fetching. |
| IPFS: a dedicated Pinata gateway (our own account), `aragon-1.mypinata.cloud`, `gateway.pinata.cloud` | Pinata gateways answered 200 from the sandbox | Primary: our own dedicated gateway. Every fetch is hash-verified, so third-party gateways are safe fallbacks. |
| IPFS pinning: Pinata / Filebase / Storacha | n/a | Re-pin every CID we archive. KB-sized JSON fits free tiers. |

**Pool:**

- Ethereum: keyed provider A (primary), keyed provider B (verification partner), keyless fallbacks, and Etherscan for the weekly rebuild.
- IPFS: R2 archive (always tried first), then our dedicated Pinata gateway, then the public Pinata gateways.

**Before committing**, run a probe Worker (preview deployment) against every candidate **from Cloudflare's network**, to replace the sandbox results.

## 8. Call budget: don't hammer anyone

Principle: **every upstream call must be caused by something.** That means a new finalized epoch, an on-chain event, a new CID, a page view of a live proposal, or a scheduled integrity check. Never poll blindly at a fixed rate for data that can't have changed.

### Ethereum

| Technique | Effect |
|---|---|
| **Head check first.** One `eth_getBlockByNumber('finalized', false)` per run. If it hasn't advanced past our cursor, stop. Finality advances once per epoch (~6.4 min). | Idle runs cost **1 call** |
| **One `getLogs` for all 6 contracts** (address array), with no per-contract calls | 1 call per run that has new blocks |
| **Event-driven reads.** Aragon contracts emit an event for every state change we display (votes, approvals, settings, membership, permissions, token transfers, execution). We only call getters for entities touched by new events. Status changes caused by *time passing* (a vote closing) are computed from stored dates with no call. | Usually **0 reads** per run |
| **Multicall3 + JSON-RPC batching** (viem `multicall`, `http({ batch: true })`) | All reads for a run become 1 HTTP request |
| **Partner cross-check only when it matters.** Provider B confirms the block hash only for blocks that contained our events, plus the cursor once per hour. | About 30 calls/day for provider B |
| **Adaptive cadence.** Cron every 5 min, but the run exits early unless: an active proposal exists (check every run), or 30 min have passed since the last scan (idle DAO). | About 48–288 head checks/day |
| **Live overlay on demand.** Open-proposal tallies refresh only when someone views the page: the server serves from KV and revalidates in `waitUntil` when older than 60 s, with a single-flight lock. | 0 calls when nobody's watching; at most 1/min per active proposal |
| **Weekly full rebuild** (not nightly), on the provider with the largest log range (Etherscan or 10k-block keyless) | About 21 calls/week, growing slowly |
| **Politeness.** Per-provider token bucket (KV), honour `Retry-After`, exponential backoff, a circuit breaker per provider, and no retries on 4xx | No bursts, ever |

**Estimate:** about 1.5k–9k calls/month to provider A, about 1k to provider B, and about 100 to Etherscan. That's well under 1% of free tiers, versus about 30–40k in the previous draft.

### Other sources

| Source | Rule |
|---|---|
| **IPFS** | Content-addressed and immutable, so each CID is fetched **once, ever** and served from R2 afterwards. Failed fetches retry with backoff (1 min → 24 h). |
| **Aragon API** | **Not polled on a timer while the chain path is healthy.** It is called (a) once per new `ProposalCreated`, for decoded actions, and (b) once a day as a cross-check (one `pageSize=50` request per body). It is only polled every 15 min while the chain verifier's breaker is open, to keep ingesting unverified records during an RPC outage. That's about 5–10 calls/day normally. |
| **Snapshot** | It's an archive: ingest once. Then one request per day to detect any new proposal; turn this off entirely if the space is formally retired. |
| **ENS** | Resolve only new addresses, and refresh each address weekly. Batch all lookups through the Universal Resolver in one multicall. |
| **Hats** | One subgraph query per day. On-chain Hats events can't be filtered by tree, so log-scanning would be wasteful. |
| **GitHub** | Webhook-driven only, with no polling. One "catch-up" diff per day guards against missed webhooks. |

### Our own API and the site

- Responses carry `ETag` + `Cache-Control` and are cached at the Cloudflare edge (Cache API on the custom domain). Repeated reads never reach D1.
- **Site builds pull data once per build.** Rebuilds are only triggered when the dataset's content hash changes, debounced to 10 min.
- Server islands are edge-cached for 60 s, and browsers never call upstream services.

## 9. Alternatives considered

| Option | Verdict |
|---|---|
| Aragon API as primary + chain failover | No. The chain path is needed anyway; Aragon's API is now one ingestor among several. |
| Aragon subgraph / SDK | Not possible: no OSx 1.4 support. |
| Own subgraph (The Graph/Goldsky), Ponder, Envio | Workable, but each adds a vendor or extra infrastructure for 6 contracts. Revisit if the scope grows. |
| Push webhooks (Alchemy Notify, QuickNode Streams) | Optional latency accelerator that triggers an immediate verify run. Polling remains the source of truth. |
| `eth_getProof` storage proofs | Strongest verification, but unnecessary given multi-provider agreement. Optional later. |

---

## 10. Implementation checklist

- [ ] Apply `0001_initial.sql` to `governance-db` (it has never been applied). Register the GitHub webhook so the docs sync actually runs.
- [ ] `0002_governance_records.sql`:
  - entity tables with provenance and verification columns
  - `observations`, `coverage`, `verification_runs`, `discrepancies`
  - `aragon_enrichment`, `ipfs_objects`, `locks`
- [ ] Pick two keyed RPC providers from different companies, plus a Pinata (or similar) account for a dedicated gateway and pinning; store all keys as secrets
- [ ] Probe Worker: test all providers and gateways from Cloudflare's network
- [ ] `src/ingest/{chain,aragon,ipfs,snapshot}.ts`, each writing through one `store/records.ts` upsert that enforces the provenance rules
- [ ] `src/verify/{incremental,weekly}.ts`, plus discrepancy resolution
- [ ] `src/net/`: per-provider token buckets, circuit breakers, multicall/batch transport, call metrics exposed on `/v1/verification`
- [ ] `/v1/verification` and per-entity `verification` objects; nightly JSON export to R2
- [ ] Site: verification banner, record badges, `/governance/verification` page
- [ ] Tests: fixture replay; simulated outages (each source throwing) to assert the degradation matrix in §2
