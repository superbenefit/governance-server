# Data Ingestion: Reliable On-chain Data on Cloudflare

Status: **design**, measured 2026-12-01. This replaces §2 of `HONO_BACKEND_PLAN.md`.

Question: how do we get `sb.dao.eth` governance data reliably and cheaply, without depending on Aragon's undocumented API (and without the defunct Cloudflare Ethereum gateway)?

**Short answer:** run our own tiny indexer in the Worker.

- **Ingestion:** poll `eth_getLogs` for our 6 contracts at the **finalized** block, across a pool of RPC providers.
- **Storage:** write the canonical data to D1, and archive every IPFS document we see to R2.
- **Self-healing:** rebuild everything from scratch nightly, which is cheap at our scale.
- **Aragon's API:** it becomes optional *cosmetic enrichment*. We never fail over to the chain because the chain is already the primary source.

---

## 1. Measurements (2026-12-01)

### Scale

| | |
|---|---|
| DAO created | block 26,329,757 |
| Chain head | about 26,536,860, so the **whole history is about 207k blocks (~29 days)** |
| Events from all 6 contracts in the first 10k blocks | 43 |
| Growth | about 7,200 blocks/day, about 2.6M blocks/year |

The 6 contracts are the DAO, Admin, both Multisigs, Token Voting and SPRB.

### Free public RPC behaviour

This is the reason we need a provider pool.

| Endpoint | Head reads | `eth_getLogs` max range | Notes |
|---|---|---|---|
| `cloudflare-eth.com` | ✗ | n/a | **Dead** (gateway shut down) |
| `ethereum-rpc.publicnode.com` | ✓ | recent blocks only | "Archive requests require…" for older ranges |
| `eth.drpc.org` (keyless) | ✓ | **100 blocks** | |
| `1rpc.io/eth` | ✓ | **50 blocks** | |
| `rpc.flashbots.net` | ✓ | about 1–9k | |
| `ethereum.public.blockpi.network` | ✓ | **5,000** | |
| `rpc.mevblocker.io` | ✓ (slow, about 6.5 s) | **10,000** | |
| `eth.llamarpc.com`, `eth.merkle.io`, `rpc.ankr.com/eth` | ✗ | n/a | failed or need a key |

The finalized block lags the head by about 82 blocks (~16 min) on every provider tested.

### IPFS gateways (proposal and plugin metadata live on IPFS)

| Gateway | Result |
|---|---|
| `ipfs.io`, `dweb.link`, `w3s.link` | **429**: "switching to a service worker gateway only" |
| `cloudflare-ipfs.com` | **Dead** |
| `gateway.pinata.cloud` | 200, but took **7 s** |
| `aragon-1.mypinata.cloud` | 200 in 1.3 s; this is Aragon's own dedicated gateway |

**IPFS is a bigger single point of failure than Aragon's API.** The content survives only as long as someone pins it (today that's Aragon's Pinata account). We should archive and re-pin it ourselves (§4).

### Plugin process names are on-chain

- `getMetadata()` on the Multisig and Token Voting plugins returns an `ipfs://` URI. For example, General Circle's resolves to `{"name":"General Circle","description":"…","processKey":"GCP"}`. So body names and slugs do **not** require Aragon's API.
- The Admin plugin has no `getMetadata()` (the call reverts), so its name comes from a static config entry.

---

## 2. Principles

1. **The chain is canonical, and Aragon is enrichment.** Failing over *from* Aragon *to* the chain would mean building the full chain path anyway and then keeping two code paths and two data shapes consistent. It is cheaper and simpler to make the chain primary and treat Aragon as optional decoration.
2. **Index at the `finalized` tag.** Finalized blocks cannot reorg, so there is no reorg handling, no rollback logic, and no confirmation-depth tuning. The cost is about 16 minutes of latency, which is irrelevant for 14-day votes. For *live* numbers on open proposals, read current state at `latest` separately (§3.4). That is a display overlay, never stored as canonical.
3. **Events are the history; view calls give current state.** Logs tell us *what happened*. `getProposal` / settings getters at a block tell us *what's true*. Use logs to find what changed, and view calls to read authoritative values.
4. **No upstream calls on the request path.** API handlers read D1/KV/R2 only. A dead RPC or IPFS gateway makes the data stale, never makes the site fail.
5. **Self-healing over cleverness.** Our full history fits in about 21 `getLogs` calls. Rebuilding from scratch nightly into a shadow table and diffing it is the simplest way to catch missed events, provider bugs and code changes.
6. **No single provider.** Use at least two independent RPC providers (ideally one keyed), and verify the block hash at our cursor against a second provider.

---

## 3. Design

### 3.1 Components (all inside the existing `governance-server` Worker)

```
Cron (*/5 * * * *)
  └─► Indexer.run()   — lease-guarded, about 1–3 s wall time, a handful of RPC calls
        1. head = getBlock('finalized')                       [provider pool]
        2. logs = getLogs({ address: [6 contracts], from: cursor+1, to: head.number })
              chunked to the active provider's max range
        3. decode with artifacts-hub ABIs → append to `chain_events` (idempotent on txHash+logIndex)
        4. for each touched proposal/plugin: multicall getProposal / settings @ head.number
        5. new metadata CIDs → enqueue IPFS archive job
        6. project into read tables (proposals, votes, memberships, permissions, holders)
        7. cursor = head.number, cursor_hash = head.hash   (same D1 batch as 6)
        8. if anything changed → fire site rebuild hook (debounced)

Cron (daily 03:17)
  └─► Reconcile: full rescan from 26329757 into shadow tables → diff → swap or alert

Queue / Workflow
  └─► IPFS archiver: fetch by CID from a gateway pool, verify the hash, store in R2 `ipfs/<cid>`, (re)pin
```

Overlapping runs:

- A D1 lease row prevents two runs at once: `UPDATE locks SET holder=?, expires=? WHERE name='indexer' AND expires < ?`. D1 serialises writes, so this is a correct mutex.
- If we later want sub-minute polling, move the indexer into a single **Durable Object** using `alarm()`. It gives single-instance execution, built-in alarm retries and its own SQLite store, and the read model stays the same.

### 3.2 RPC provider pool

```ts
const transport = fallback(
  [
    http(env.RPC_PRIMARY),          // keyed: Alchemy / Infura / dRPC paid key, as a wrangler secret
    http(env.RPC_SECONDARY),        // keyed, different company
    http('https://rpc.mevblocker.io'),                         // keyless, 10k getLogs range
    http('https://ethereum.public.blockpi.network/v1/rpc/public'), // keyless, 5k range
  ],
  { rank: false, retryCount: 2 },
);
```

- Each provider entry carries a `maxLogRange`. The chunker uses the active provider's limit and halves the range when it gets a "range too large" error.
- **Cross-check:** every run, ask a *different* provider for the hash of block `cursor`. A mismatch (a buggy or lying node) halts the run and raises an alert.
- **Steady state fits keyless limits.** A 5-minute window is about 25 blocks, which fits even dRPC's 100-block limit. Keys mainly buy rate limits and reliability.
- **Cost:**
  - Steady state is about 288 runs/day × 3–4 calls, roughly **30k calls/month**.
  - The nightly rebuild adds about 21 calls/day, growing by about 260/year.
  - This is about 0.1% of a typical free tier (Alchemy and Infura free tiers are in the millions of compute units or credits per month), so expect **$0**.
- **Historical voting power needs no archive node.** It comes from ERC20Votes checkpoints (`getPastVotes`, `getPastTotalSupply`), which are view calls on *current* state.
- **A different trust domain (optional):** Etherscan's API v2 (free key) can serve `getLogs` over large ranges. It is useful as an independent source for the nightly reconcile.

### 3.3 What we ingest and how it is derived

| Display data | Source on-chain | Aragon API needed? |
|---|---|---|
| Bodies, kind, address | DAO `Granted`/`Revoked` + plugin `supportsInterface` / known plugin repos | No |
| Body name and process key (`GCP`) | plugin `getMetadata()` → IPFS (Admin: config) | No |
| Settings (thresholds, durations) | `getVotingSettings()`, `multisigSettings()` and their `*SettingsUpdated` events | No |
| Members | Multisig `MembersAdded`/`MembersRemoved`; SPRB `Transfer` + `DelegateVotesChanged`; Admin = holders of `EXECUTE_PROPOSAL_PERMISSION` on the admin plugin (from `Granted`/`Revoked`) | No |
| Permissions graph (incl. conditions) | DAO `Granted(permissionId, here, where, who, condition)` / `Revoked` | No (permission names: hash table of known ids) |
| Proposals | `ProposalCreated` (id, creator, dates, metadata URI, actions) + `getProposal()` | No |
| Proposal numbering (`GCP-1`) | creation order per plugin | No (derived; cross-checked) |
| Title, description | proposal metadata on IPFS (archived to R2) | No |
| Votes and approvals | `VoteCast`, `Approved` | No |
| Execution | `ProposalExecuted`, DAO `Executed` | No |
| Status | computed from the above (`domain/status.ts`) | No |
| **Human-readable actions** | raw `actions[]` from the event; decode with known ABIs (artifacts-hub, ERC-20, DAO) + **Sourcify** for verified targets + 4byte signature fallback | Optional (nicer labels) |

**Result:** everything except prettier action labels comes from the chain plus IPFS.

### 3.4 Live overlay for open proposals

- For proposals with status `active`, a separate cron path (or the server-island request, with a 60 s cache) multicalls `getProposal(id)` at `latest`. It stores the result in KV as `live:<proposalId>`, tagged `{ block, at }`.
- The UI shows it as "live (unconfirmed)" next to the finalized tally. If it's missing, the UI just shows the finalized numbers.

### 3.5 IPFS: archive, verify, re-pin

- **Fetch** from a pool:
  - `aragon-1.mypinata.cloud` (fast; today's de-facto source)
  - `gateway.pinata.cloud`
  - our own pinning provider's dedicated gateway
  - optionally a trustless gateway with `Accept: application/vnd.ipld.raw`
- **Verify:** request the raw block (`?format=raw`), check that its sha256 equals the CID's multihash digest, then decode UnixFS. This makes *any* gateway safe to use, and we never store unverified content. Alternatively use `@helia/verified-fetch`.
- **Store** in R2 at `ipfs/<cid>`. Content addressing means it is immutable, so it is fetched once, kept forever and served from R2.
- **Re-pin** every CID with a pinning service we control (Pinata, Filebase or Storacha; free tiers are plenty for KB-sized JSON). Then the DAO's proposal texts survive even if Aragon stops paying for its Pinata.
- If a CID is unfetchable, store a `pending` row, retry with backoff via Queue/Workflow, and render the proposal with "metadata unavailable" plus its on-chain fields.

### 3.6 Aragon API as optional enrichment

- **Where it's called from:** only from cron, behind `ARAGON_PROXY_ENABLED`, with a circuit breaker (after 3 failures, skip it for 1 h; state in KV). Every response is Zod-validated, and on any problem we skip.
- **Where results go:** a separate `aragon_enrichment` table (`proposal_id`, `decoded_actions`, `fetched_at`). It never overwrites canonical tables, and the UI merges it at read time. If it's stale or missing, we fall back to our own decoding, then to raw calldata.
- **Cross-checks:** compare Aragon's numbering, member counts and proposal count with ours, and alert on divergence. This catches bugs on *both* sides.
- **Replaceability:** when the backend is retired, whatever succeeds it (the `aragon-domain` package, an Envio indexer, a public API) plugs in behind the same adapter. Nothing else changes.

### 3.7 Freshness to the site

- If a run changed any projection, fire the site rebuild (GitHub `repository_dispatch` or a Workers Builds deploy hook), debounced to at most once per 10 min.
- Worst-case staleness of static pages is about 16 min (finality) + 5 min (cron) + build time. Live tallies come from the overlay.

---

## 4. Monitoring

`GET /v1/health` returns:

```json
{
  "indexer": {
    "cursor": 26536780,
    "finalizedHead": 26536781,
    "lagBlocks": 1,
    "lastRunAt": "…",
    "lastRunOk": true,
    "provider": "rpc_primary"
  },
  "reconcile": { "lastAt": "…", "diffs": 0 },
  "ipfs": { "pending": 0, "archived": 37 },
  "aragon": { "breaker": "closed", "lastDivergence": null }
}
```

Alert via a Workers Logs alert, or a free uptime checker polling `/v1/health` with assertions, when any of these happen:

- lag > 300 blocks (about 1 h)
- two consecutive failed runs
- a reconcile diff
- a provider hash mismatch
- IPFS pending > 0 for more than 24 h

---

## 5. Alternatives considered

| Option | Verdict |
|---|---|
| **Aragon proxy as primary + chain failover** | No. It needs the full chain path anyway, doubles the code paths, and the API is undocumented and scheduled for retirement. |
| **Aragon subgraph / SDK** | Not possible: no OSx 1.4 support. |
| **Our own subgraph** (The Graph / Goldsky) | Workable and standard, but it adds a third-party host, query billing or limits, and AssemblyScript mappings, and we'd still want a fallback. Overkill for about 6 contracts and dozens of events. Revisit if we ever index many DAOs. |
| **Ponder** (self-hosted TS indexer) | Excellent DX, but it needs long-running Node + Postgres outside Cloudflare. Revisit if the data grows. |
| **Envio HyperIndex / HyperSync** | Fast backfills, but it's another vendor and needs an API token. Not needed at our scale. |
| **Push webhooks** (Alchemy Notify, QuickNode Streams) | A good optional *accelerator*: a signed webhook triggers an immediate index run. Polling stays the source of truth. Add it only if 5–20 min latency becomes a problem. |
| **Durable Object + outbound WebSocket `eth_subscribe`** | Possible, but you still need polling to recover from disconnects. Not worth it for governance timescales. |

---

## 6. Implementation checklist

- [ ] `src/sources/chain/providers.ts`: provider pool with per-provider `maxLogRange`; env `RPC_PRIMARY` and `RPC_SECONDARY` as secrets
- [ ] `src/sources/chain/abis/`: vendored from `aragon/artifacts-hub` at a pinned commit
- [ ] `migrations/0002_chain.sql`:
  - `chain_cursor`, `chain_events` (raw, idempotent), `locks`
  - projections: `bodies`, `proposals`, `votes`, `memberships`, `permissions`, `token_holders`
  - `ipfs_objects`, `aragon_enrichment`
- [ ] `src/jobs/indexer.ts` (incremental), `src/jobs/reconcile.ts` (nightly full rebuild + diff)
- [ ] `src/sources/ipfs/`: gateway pool, raw-block hash verification, R2 archive, pinning client
- [ ] `src/sources/aragon/proxy.ts`: breaker, Zod, enrichment table only
- [ ] Tests: replay `test/fixtures/aragon/*` and recorded logs through the projections; assert they match Aragon's numbers for `GCP-1` and the member counts
- [ ] `/v1/health` indexer section and alerts
