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
| Web3 gateways on the account's zones | None configured. |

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
| **Chain indexer** | cron every 5 min | events at the `finalized` block. Records are born `verified`, because ingesting them *is* verifying them. |
| **Aragon API** (`app.aragon.org/api/backend/v2`) | cron every 5 min, circuit breaker | new proposals or metadata not yet seen, as `unverified`; decoded action labels into `aragon_enrichment` |
| **IPFS archiver** | queue, on new CID | verified bytes to R2 at `ipfs/<cid>`; titles and descriptions |
| **Snapshot** | daily (archive only) | legacy proposals and votes (`origin='snapshot'`) |
| **Governance repo** | GitHub webhook → Workflow | documents (existing pipeline) |
| **Manual** | members-tier admin route (later) | corrections and annotations, `unverified` until checked |

**Live overlay (not a record).** For active proposals, a separate read at `latest` goes into KV (`live:<id>`). It is shown as "live, unconfirmed" next to the verified tally.

---

## 5. Verifier

### 5.1 Every 5 minutes (incremental)

1. `head` = the finalized block, read from **two independent providers**. If their hashes disagree, stop and alert.
2. Extend `coverage` from the last `to_block` to `head`. Fetch logs for the 6 contracts in chunks sized to the provider's limit.
3. **Completeness:** every decoded event must map to a D1 record. Create it if it's missing; if an `unverified` record already exists for it, promote it to `verified`.
4. **Correctness:** for each touched entity, multicall the authoritative getters (`getProposal`, settings, `isMember`, `getPastVotes` …) at `head`. Compare field by field and apply the conflict rules.
5. Write the `verification_runs` row and update `/v1/verification`.

### 5.2 Nightly (full rebuild)

Rescan from creation block 26,329,757 into shadow tables, diff against live tables, and record discrepancies. Our whole history is about 207k blocks, so this is cheap:

- about 21 calls at a 10k-block range
- about 260 calls at the Cloudflare gateway's 800-block range

It catches anything incremental runs missed, and any code changes.

### 5.3 Off-chain verification (where possible)

- **IPFS:** recompute the CID from the bytes (sha256 of the raw block equals the CID multihash). Stored metadata is then provably the content the on-chain URI commits to.
- **Snapshot:** each proposal and vote is an EIP-712 message signed by its author, with an IPFS receipt. We can verify the signature and the receipt hash, proving it came from the author's address even though Snapshot itself is off-chain. Phase 2.
- **Governance docs:** content hash, plus the git commit SHA (already in the sync pipeline).

### 5.4 Trust model

- "Verified" means *at least two independent RPC providers returned the same block hash, and the record matches what the contracts report at that block*.
- `eth_getProof` (Merkle proofs against the block state root) would remove even that assumption. Cloudflare's gateway supports it, but it is overkill for our needs. Note it as an option, not a requirement.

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
  "providers": ["cloudflare", "alchemy"]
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

## 7. Ethereum access options (re-evaluated)

### Note on sandbox testing

The earlier RPC and IPFS probes ran from a sandbox behind an egress proxy and firewall. Generic network failures there ("HTTP request failed", "fetch failed") are **inconclusive**. Only responses carrying a provider-generated error body count as evidence. The table below separates the two; anything inconclusive should be re-tested from a Worker.

| Option | Status | Notes |
|---|---|---|
| **Cloudflare Web3 Ethereum Gateway** (custom hostname, e.g. `eth.superbenefit.dev`) | **Available.** Only the legacy *public* `cloudflare-eth.com` endpoint is deprecated (Cloudflare docs, "Legacy gateway migration"). | Paid add-on with usage-based billing; 500k requests included on every plan; full + archive nodes. `eth_getLogs` ✅ (max **800 blocks**), `eth_call` ✅, `eth_getProof` ✅. Filters and subscriptions ❌. First-party: same account, no third-party keys. **Recommended primary**, subject to checking the add-on price. |
| Cloudflare Web3 **IPFS** gateway (Universal Path) | Available (same add-on) | Gives us our own IPFS gateway hostname, in place of the degrading public ones. |
| `cloudflare-eth.com` (legacy public) | Deprecated per Cloudflare docs; returned a JSON-RPC error (`-32046 Cannot fulfill request`) generated by the server itself | Don't use. |
| Keyed providers (Alchemy, Infura, dRPC, QuickNode, Chainstack) | Not tested (need keys) | Free tiers far exceed our ~30k calls/month. Use one as the **independent second provider** for hash cross-checks. |
| Keyless: MEV Blocker (10k-block logs), BlockPI (5k), Flashbots (~1k+), dRPC (100), 1rpc (50), publicnode (recent blocks only) | Responded from the sandbox with provider-generated limits | Fine as third-tier fallbacks. |
| Keyless: llamarpc, merkle, ankr | **Inconclusive** (generic failures from the sandbox) | Re-test from a Worker. |
| Etherscan API v2 (free key) | Not tested | Large log ranges; a fully independent trust domain for the nightly rebuild. |
| IPFS: `ipfs.io`, `dweb.link`, `w3s.link` | 429 with a provider-generated "switching to service worker gateway only" message, so this is a real policy change | Avoid for server-side fetching. |
| IPFS: `aragon-1.mypinata.cloud`, `gateway.pinata.cloud` | 200 from the sandbox (1.3 s and 7 s) | Fallback sources. Hash verification makes any gateway safe. |
| IPFS: `cloudflare-ipfs.com` | Deprecated per Cloudflare docs (the sandbox failure alone was inconclusive) | Use a Cloudflare custom IPFS gateway instead. |

**Recommended provider pool:**

1. Cloudflare Ethereum Gateway (primary)
2. One keyed provider from a different company (verification partner)
3. Keyless fallbacks

For IPFS: a Cloudflare custom IPFS gateway, then Pinata, with every fetch hash-verified and archived to R2. Then re-pin every CID with a pinning service we control.

**Volume** (steady state, every 5 min): about 25 new blocks per run, so 1 `getLogs` call plus a handful of reads. That is about 30–40k requests/month, well inside the gateway's 500k included. The nightly rebuild adds about 260 calls/day at the 800-block limit.

**Before committing**, run a probe Worker (or a temporary `/internal/probe` route on a preview deployment) that exercises each provider and gateway **from Cloudflare's network**. That replaces the sandbox results with production-network ones.

---

## 8. Alternatives considered

| Option | Verdict |
|---|---|
| Aragon API as primary + chain failover | No. The chain path is needed anyway; Aragon's API is now one ingestor among several. |
| Aragon subgraph / SDK | Not possible: no OSx 1.4 support. |
| Own subgraph (The Graph/Goldsky), Ponder, Envio | Workable, but each adds a vendor or extra infrastructure for 6 contracts. Revisit if the scope grows. |
| Push webhooks (Alchemy Notify, QuickNode Streams) | Optional latency accelerator that triggers an immediate verify run. Polling remains the source of truth. |
| `eth_getProof` storage proofs | Strongest verification, but unnecessary given multi-provider agreement. Optional later. |

---

## 9. Implementation checklist

- [ ] Apply `0001_initial.sql` to `governance-db` (it has never been applied). Register the GitHub webhook so the docs sync actually runs.
- [ ] `0002_governance_records.sql`:
  - entity tables with provenance and verification columns
  - `observations`, `coverage`, `verification_runs`, `discrepancies`
  - `aragon_enrichment`, `ipfs_objects`, `locks`
- [ ] Decide on and enable the Cloudflare Web3 Ethereum (+ IPFS) gateway on `superbenefit.dev`; add one keyed provider secret
- [ ] Probe Worker: test all providers and gateways from Cloudflare's network
- [ ] `src/ingest/{chain,aragon,ipfs,snapshot}.ts`, each writing through one `store/records.ts` upsert that enforces the provenance rules
- [ ] `src/verify/{incremental,nightly}.ts`, plus discrepancy resolution
- [ ] `/v1/verification` and per-entity `verification` objects; nightly JSON export to R2
- [ ] Site: verification banner, record badges, `/governance/verification` page
- [ ] Tests: fixture replay; simulated outages (each source throwing) to assert the degradation matrix in §2
