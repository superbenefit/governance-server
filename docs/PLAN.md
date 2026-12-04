# SuperBenefit Governance: System Plan

Status: **agreed**, 2026-12-04. This is the single plan for the governance server and the site that consumes it.

Research behind it is in `superbenefit/governance-site/.docs/research/` (`aragon-tooling.md`, `sb-dao-onchain.md`, `rpc-providers.md`, `chain-queries.md`). Real Aragon API responses for our DAO are in `test/fixtures/aragon/`, used only as test fixtures.

---

## 1. Goal

A public site that shows SuperBenefit's governance: its **structure**, **members** and **proposals**, next to the existing agreements and policies.

The server owns the data and the site only renders it. The site reads the server through Astro **live collections**: one loader module is the only site code that knows the server, so the server's internals can change without touching the pages.

### Requirements

| | Requirement |
|---|---|
| R1 | **Structure:** governance bodies (Admin, the two multisigs, token voting), their settings and who can do what. |
| R2 | **Members** of each body (admins, signers, token holders with voting power), with ENS names. |
| R3 | **Proposals** from Aragon (with status, votes and actions) and from the retired Snapshot space. |
| R4 | **Evidence:** every on-chain record links to its transaction and log on Etherscan and Blockscout. |
| R5 | **Act:** each Aragon proposal links to its page in the Aragon app, where voting happens for now. |
| R6 | **Data age** is shown on every page, with a warning when sync has stalled. |
| R7 | Agreements and policies, from the site's git submodule (as today). |

**Freshness:** everything within about 30 min (15 min sync interval + finality lag). Settled proposals never change.

**Out of scope for v1:** interactive voting/proposing, Hats roles, MCP, DAOIP-2, cryptographic proofs and in-browser validation.

---

## 2. Architecture

```
 Ethereum (PublicNode, Pocket) · IPFS · ENS
        │  cron every 15 min: sync()
        ▼
 governance-server   Worker: Hono + D1 · read-only JSON API /v1
        │  service binding (HTTP); Workers Cache, max-age 60 s + stale-if-error
        ▼
 governance-site     Worker: Astro 7 + Starlight
                     live collections → governance pages rendered on request,
                     cached by Astro route caching (Workers Cache, 5 min)
                     agreements/policies prerendered from the submodule
```

Two Workers, one D1 database, one cron. No KV, R2, queues or workflows. No secrets.

The **API is the contract** between the two. The site never reads D1 or the chain.

---

## 3. The DAO

`sb.dao.eth` = `0x652Bfd63FE50Ea2F6D0163a7FAF1E8f21C2870CD`: Aragon OSx 1.4 on Ethereum mainnet, created at block 26,329,757.

| Body | Plugin | Address | Notes |
|---|---|---|---|
| Admin | Admin 1.2 (EIP-1167 clone) | `0x2333d0fFd18B4672418b2649753CF04c11E7c6d2` | Each admin executes alone. |
| General Circle (`GCP`) | Multisig 1.3 | `0x05e781bDa6365D97bF80bF053E39d9490D1e6020` | 3 of 6. |
| Operational Governance (`CELL`) | Multisig 1.3 | `0xEbfE24114B17c662181447AE7176063c09148bf7` | 2 of 2. |
| Community Governance (`SBP`) | TokenVoting 1.5 | `0x59e266D8d2715773ec640Dd7B1EDaC507929Efd8` | SPRB v2 token `0x55f4a38deB10823eBcd01433df4ed037733C2268`; can only call `setMetadata`. |

ABIs are vendored from `aragon/artifacts-hub` at commit `8973f71` (Admin 1.2, Multisig 1.3, TokenVoting 1.5, DAO 1.4, GovernanceERC20).

---

## 4. Sync (server)

One function, `sync()`, run by the cron `*/15 * * * *`. Each run:

1. **Pin** the `finalized` block `F`. Every read in the run is at `F`, so there is nothing to handle for reorgs.
2. **Logs:** `eth_getLogs` from `cursor + 1` to `F` for the watched addresses (the DAO, the plugins, the token) and the events we decode.
   - Ranges are chunked adaptively: halve on a range error, grow after successes.
   - PublicNode only serves logs from roughly the last 10k–40k blocks, so older ranges (first backfill, catch-up after an outage) go to Pocket.
   - Each chunk's log count is compared with a second provider; on a mismatch nothing is applied and the run stops.
   - The cursor advances per applied chunk, so a long backfill spreads over several runs.
3. **Store** the decoded events (`events` table), then **rebuild** plugins, members, permissions, proposals and votes from all stored events. The dataset is small enough to recompute every run.
4. **Read state** at `F` in one Multicall3 batch:
   - `getProposal` and `hasSucceeded` for every proposal not yet settled;
   - checks: `addresslistLength()` per multisig and `totalSupply()` on the token must match what the events give. On a mismatch the run is recorded as failed.
5. **Metadata:** fetch new IPFS CIDs (proposal and plugin metadata) once. A CIDv0 is verified by re-encoding the bytes as a single UnixFS block (`ipfs-unixfs-importer` defaults) and comparing; anything else stays "metadata pending".
6. **Names:** resolve ENS names for new addresses with viem `getEnsName` (it follows CCIP-Read); refresh after 7 days.
7. **Record** `cursor`, `synced_at` and `last_error`.

**New plugins:** when the DAO grants `EXECUTE_PERMISSION` to a new address, its implementation is looked up in the artifacts-hub address book. A known plugin type is added to the watch list and backfilled from that block; an unknown one is listed on `/v1/status` as unsupported.

### Proposal status

Status comes from contract getters at `F`; the rules below are from the verified source of the installed builds. Names follow gov-ui-kit's `ProposalStatus`.

| Plugin | Status | Settled? |
|---|---|---|
| Admin | Always `EXECUTED` (it executes in the same transaction that creates the proposal). | yes |
| Multisig | `executed` → `EXECUTED`. Else `t(F) < startDate` → `PENDING`; `t(F) ≤ endDate` → `ACTIVE`; otherwise `EXPIRED`. | when `EXECUTED` or `EXPIRED` |
| TokenVoting | `executed` → `EXECUTED`. Else `t(F) < startDate` → `PENDING`; `t(F) < endDate` → `ACTIVE`; otherwise `hasSucceeded` → `ACCEPTED` (passed, awaiting execution; execution never expires) or `REJECTED`. | when `EXECUTED` or `REJECTED` |

- Tallies come from `getProposal`; the vote list comes from `VoteCast` (latest per voter, since VoteReplacement mode allows re-voting) and `Approved` events.
- Settled proposals are not re-read. `ACCEPTED` proposals are re-read every run until executed.
- `canExecute` is never used for status (on Admin it is always `true`).
- Numbering is per plugin, in creation order (`GCP-1`, `SBP-1`, …), matching the Aragon app's slugs.

### Providers

`RPC_URLS` is an ordered list: PublicNode (`ethereum-rpc.publicnode.com`), Pocket (`eth.api.pocket.network`), then BlockPI and MEV Blocker as tested alternates. All are keyless. Every outbound call has a timeout and a response size cap, and every response is Zod-validated before use. A `null` result is treated as "unavailable", never as "empty".

### Snapshot

The retired space (16 proposals, 101 votes) is imported once by a local script, `scripts/import-snapshot.ts`. Its output is committed as a D1 seed migration. Records are labelled "Legacy (off-chain)" and link to Snapshot.

---

## 5. Data (D1 `governance-db`, one migration)

| Table | Contents |
|---|---|
| `sync_state` | one row: `cursor_block`, `cursor_hash`, `synced_at`, `last_error` |
| `events` | `block`, `log_index`, `tx`, `address`, `name`, `args` (JSON), raw `topics` and `data`. PK `(block, log_index)`. |
| `plugins` | `address`, `kind`, `slug`, `name`, `settings` (JSON), `metadata_cid`, `supported` |
| `proposals` | `source` (aragon/snapshot), `plugin`, `proposal_id`, `slug`, `status`, `title`, `summary`, `description`, `actions` (JSON), `tally` (JSON), `start_date`, `end_date`, `created_tx`, `executed_tx`, `metadata_cid`, `read_block` |
| `votes` | `proposal_slug`, `voter`, `option`, `weight`, `tx`, `log_index` |
| `members` | `plugin`, `address`, `role`, `weight` |
| `permissions` | `where_addr`, `who_addr`, `permission_id`, `condition_addr` |
| `names` | `address`, `ens`, `resolved_at` |

Everything except `sync_state`, `events` and `names` is rebuilt from `events` and the latest reads.

---

## 6. API (`/v1`, read-only)

| Route | Returns |
|---|---|
| `GET /v1/dao` | DAO identity, bodies with settings, permissions |
| `GET /v1/proposals?body=&status=&source=` | proposal list |
| `GET /v1/proposals/{slug}` | proposal, votes, actions, evidence (tx, log index), Aragon app URL |
| `GET /v1/members?body=` | members with roles, weights and names |
| `GET /v1/members/{address}` | one member's memberships and votes |
| `GET /v1/status` | cursor block, `synced_at`, `last_error`, unsupported plugins |
| `GET /v1/openapi.json` | generated from the route schemas |

- Every response has `asOf` (block and time).
- Actions are decoded with the vendored ABIs (DAO, our plugins, ERC-20); anything else is returned as raw target, value and calldata.
- Descriptions are returned as stored (the Aragon app writes HTML). The site sanitizes them.
- `Cache-Control: public, max-age=60, stale-if-error=86400`, with Workers Cache enabled on the server. Workers Cache also covers the site's calls through the service binding. The short `max-age` keeps it from adding to the site's page cache; `stale-if-error` is what keeps the site working when the server or D1 is down.

**Security:** `GET`/`HEAD` only; Zod on every parameter (addresses checksum-normalised, slugs pattern-matched); handlers read D1 only, so a request can never cause an upstream call; CORS `*` without credentials; one JSON error shape with no upstream details; no secrets.

**Code layout:** `src/index.ts` (fetch + scheduled), `src/api/` (Hono routes and schemas), `src/sync/` (`rpc`, `logs`, `apply`, `status`, `ipfs`, `ens`, `sync`), `src/db/`, `abi/`, `migrations/`, `scripts/import-snapshot.ts`. Dependencies: `hono`, `@hono/zod-openapi`, `zod`, `viem`, `ipfs-unixfs-importer`.

---

## 7. Site (`governance-site`)

- **Rebuild on Astro 7 + Starlight + `@astrojs/cloudflare`.** Keep the submodule, the domain and the design tokens. Drop the Snapshot loader, the custom sidebar and page frame, and the debug pages.
- **Rendering mode:** Astro's default (static) output with the Cloudflare adapter. Agreements and policies are prerendered (Starlight's default `prerender: true`). Governance routes set `export const prerender = false` and render inside `<StarlightPage>`, with a fixed sidebar (Governance, Proposals, Members, Agreements, Policies).
- **Live collections** (`src/live.config.ts`): `bodies`, `proposals`, `members` and `status`, all backed by one live loader, `src/loaders/governance.ts`.
  - The loader is the only code that knows the server. It calls the `GOVERNANCE` service binding (`import { env } from 'cloudflare:workers'`), or `GOVERNANCE_URL` in local dev.
  - `loadCollection` maps filters to query parameters (`getLiveCollection('proposals', { body: 'gcp', status: 'ACTIVE' })`); `loadEntry` fetches one slug or address.
  - Types come from `/v1/openapi.json` (`npm run api:types`) through the `LiveLoader<…>` generics, so there is no second schema in the site.
  - Each entry returns a `cacheHint`: `tags` (`proposals`, `proposal:GCP-1`, `members`, …) and `lastModified` (the server's `synced_at`).
  - Loader errors (server down, entry not found) come back as `error` from `getLiveEntry` / `getLiveCollection`; pages render a 404 or a "data unavailable" state.
- **Caching:** Astro route caching with the Cloudflare provider (`cache: { provider: cacheCloudflare() }`, which turns on Workers Cache for the site).
  - `routeRules` give every governance route `{ maxAge: 300, swr: 600 }`; pages also pass the loader's `cacheHint` to `Astro.cache.set()`.
  - Settled proposal pages set `maxAge: 86400`.
  - The Cloudflare provider is still marked experimental, so Astro and the adapter are pinned to exact versions. If it changes, the fallback is the same thing done by hand: a `Cache-Control` header and `"cache": { "enabled": true }` in `wrangler.jsonc`.
  - No purge on sync in v1: pages expire within 5 min and the sync runs every 15 min.
- **Pages:** `/governance`, `/governance/[body]`, `/proposals`, `/proposals/[slug]`, `/members`, `/members/[address]`.
- **Proposal page:** status, tally, votes, decoded actions, sanitized description (`sanitize-html`), evidence links (Etherscan and Blockscout for each tx and log), and "Open in Aragon" for Aragon proposals.
- **Data age:** every governance page shows "as of block N, time". If `synced_at` is more than 2 h old, a warning banner says so.
- Pages render fully without JavaScript.
- **License:** MIT.

---

## 8. Failure behaviour

| Failure | Effect |
|---|---|
| One RPC down | The next provider in `RPC_URLS` takes its place. |
| Fewer than two RPCs agree | The run applies nothing; data ages and the banner shows it. |
| IPFS down | "Metadata pending", retried each run. |
| Server or D1 down | The site's cached pages keep serving; on a page miss, the server's Workers Cache returns its last API responses for up to a day (`stale-if-error`). Agreements and policies are static. |
| Unknown plugin installed | Listed on `/v1/status`; supported by adding its ABI and redeploying. |

---

## 9. Build order

**Server**

1. Fresh scaffold: wrangler config (D1, cron, Workers Cache), the migration, test setup. The proof-of-concept code is removed.
2. RPC layer: provider list, finalized pin, adaptive chunked `getLogs`, second-provider count check, Multicall3.
3. ABIs and event decoding; the watch list and new-plugin discovery.
4. Rebuilding plugins, members, permissions, proposals and votes from events, with the totals checks.
5. Proposal status from getters (§4 table) and numbering.
6. IPFS metadata and ENS names.
7. `sync()` and the cron: cursor, per-chunk progress, `sync_state`.
8. Read API, OpenAPI and caching.
9. Snapshot import script and seed migration.
10. Deploy, backfill, and a one-time comparison of every proposal and member list against the Aragon app.

**Site**

11. Astro 7 + Starlight scaffold with agreements and policies from the submodule.
12. The governance live loader and live collections, generated types, the service binding and route caching.
13. Governance and body pages.
14. Proposal list and proposal page.
15. Member list and member page.
16. Data-age banner, then cut-over on the existing domain.

---

## 10. Decisions

| Decision | Value |
|---|---|
| Platform | Cloudflare Workers + D1; 2 Workers, 1 database |
| Data source | Ethereum via keyless public RPCs; no Aragon API, no Cloudflare Web3 gateway, no light client |
| Sync | one cron, every 15 min, reads at the finalized block |
| Verification | second-provider log count, on-chain totals, evidence links; no proofs |
| Server ↔ site | read-only JSON API over a service binding, read by Astro live collections through one loader |
| Site rendering | static output; governance routes on demand in `<StarlightPage>`, cached with Astro route caching (`cacheCloudflare`) |
| Snapshot | imported once, committed as seed data |
| Site license | MIT |
