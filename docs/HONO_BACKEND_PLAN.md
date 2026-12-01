# Governance Server: Hono Backend Plan

Status: **proposal**, researched 2026-12-01.

Goal: turn `governance-server` into a proper, secure Hono app on Cloudflare Workers that is **the single backend for governance-site**. It aggregates and normalises:

- **Aragon OSx** (`sb.dao.eth`), the new primary governance system
- **Snapshot** (`superbenefit.eth`), the legacy proposals
- **governance repo** documents (already synced to R2/D1)
- **Hats**, **ENS**, and the **SPRB v2** token

Research backing this plan lives in `superbenefit/governance-site` → `.docs/research/`. Real Aragon API responses for our DAO are saved as fixtures in `test/fixtures/aragon/`.

---

## 1. Current state (audit, 2026-12-01)

The deployed Worker (`governance-server.superbenefit.dev`) is up, and `/api/v1/proposals` returns Snapshot data. Problems found:

### Broken

| # | Finding | Evidence |
|---|---|---|
| B1 | `ETH_RPC_URL=https://cloudflare-eth.com` is dead. It answers `{"code":-32046,"message":"Cannot fulfill request"}`. | Tested live. `/api/v1/members` returns `[]`. |
| B2 | `SPRB_CONTRACT_ADDRESS` is unset. It should be SPRB **v2** `0x55f4a38deB10823eBcd01433df4ed037733C2268`. Membership is no longer "SPRB holders" anyway; it is spread across 4 Aragon bodies. | `wrangler.jsonc` |
| B3 | `eth_getLogs` runs from block `0x0` to `latest` in a single call, which every real RPC rejects. | `src/data/sources/sprb.ts` |
| B4 | `npx tsc --noEmit` reports **26 type errors**: `sync/parser.ts` (10), the MCP tools (13), and `index.ts` (2). | Ran locally. |
| B5 | The governance-doc route fetches `governance.md`, but the repo has `GOVERNANCE.md`. R2 keys are case-sensitive. | `routes/daoip2/governance-doc.ts` |
| B6 | Proposals are Snapshot-only. There is no Aragon support at all. | |

### Security / robustness

| # | Finding | Risk |
|---|---|---|
| S1 | The Hono app has **no middleware**: no security headers, no CORS policy, no error handler, no request-size limit. `SECURITY_HEADERS` is only applied to MCP and 429 responses. | Inconsistent headers; default error pages. |
| S2 | **Cost amplification.** `GET /api/v1/members` calls `buildMembersPayload()`, which scans the chain on *every request*, bypassing KV. `GET /proposals/:id` and the governance-doc fallback also hit upstream on every request, the latter with our `GITHUB_TOKEN`. | Anyone can burn our RPC, GitHub and Snapshot quotas with 100 req/min per IP. |
| S3 | `/internal/refresh` compares the secret with `!==`, which is not constant-time. It is also exposed on the public hostname. | Timing side channel; force-refresh as a DoS lever. |
| S4 | `/api/v1/docs` loads **unpinned** `@scalar/api-reference` from jsDelivr with no CSP or SRI. `@scalar/hono-api-reference` is installed but unused. | Supply-chain script injection on our origin. |
| S5 | There is no input validation (`role`, `group`, `status`, `:address` are used raw). `@hono/zod-openapi` is installed but unused, and the OpenAPI spec is hand-written and drifts. | Unexpected states; no contract for the site. |
| S6 | Upstream responses are trusted blindly: no timeouts, no schema validation, no size limits. Snapshot and IPFS markdown flows through to clients. | A hung or malicious upstream can stall Workers or inject HTML. |
| S7 | `ens:profiles` is a single ever-growing KV blob with read-modify-write races. | Lost updates; 25 MiB value limit eventually. |
| S8 | `env.d.ts` is hand-written, and `compatibility_date` is `2025-03-10`. | Bindings drift; missing runtime fixes. |

Things that are already good and should be kept:

- GitHub webhook HMAC verification with delivery-id replay protection
- A stateless per-request MCP server
- The Workers rate-limit binding
- The workflow-based GitHub → R2/D1 sync
- The parameterised D1 queries
- The tiered auth *design* (`auth/`)

---

## 2. Data-source strategy for Aragon

Facts that drive the design (details in the research docs):

- The OSx **subgraph and `@aragon/sdk-client` do not support OSx 1.4**, and our DAO is 1.4.0.
- Aragon's backend (`backend.aragonservices.in`) needs an API key. The App proxies it keylessly at `https://app.aragon.org/api/backend/v2/...`. That route is **undocumented**, and the backend is slated for retirement (Aragon ADR, 2026-10-06), moving to a private Envio indexer.
- Our DAO is small: 4 plugins, about 61 addresses, and a handful of proposals. A self-run indexer is cheap.

**Decision: a hybrid approach. The chain is the source of truth, and the Aragon proxy is optional enrichment.**

```
            ┌───────────────────────── cron (every 5 min) ─────────────────────────┐
            │                                                                      │
 RPC (viem, fallback transports)                          Aragon proxy (feature-flagged)
  • getLogs in chunks from cursor                           • process names/keys, numbering cross-check
  • readContract for touched proposals / settings           • decoded actions (until we decode ourselves)
            │                                                         │
            ▼                                                         ▼
   D1: plugins, proposals, votes, memberships, permissions, cursors  ◄─┘ (merge; chain wins on conflict)
            │
   IPFS metadata (CID-validated, size-capped, sanitised) → R2 / D1
```

### 2.1 On-chain indexer (Workers cron + D1)

- **Client:** `viem` with `fallback([http(env.ETH_RPC_URL /* keyed provider, secret */), http('https://ethereum-rpc.publicnode.com')])`. Every call gets `AbortSignal.timeout(10_000)`.
- **ABIs and addresses:** vendored from `aragon/artifacts-hub` (pinned commit) into `src/sources/aragon/abis/` as `as const` exports.
- **Cursor:** stored per contract in D1 (`chain_cursors`). Logs are fetched in chunks of about 2–5k blocks with a confirmation lag of about 12 blocks, starting from DAO creation block **26329757**.
- **Events to ingest.** Confirm the exact v1.4 signatures from the artifacts-hub ABIs.
  - DAO: `Granted`, `Revoked` (the permission graph, including the condition address), `MetadataSet`, `Executed`.
  - Admin, Multisig and TokenVoting: `ProposalCreated` (id hash, creator, start, end, metadata bytes, actions) and `ProposalExecuted`.
  - TokenVoting: `VoteCast`, `VotingSettingsUpdated`.
  - Multisig: `Approved`, `MembersAdded`, `MembersRemoved`, `MultisigSettingsUpdated`.
  - SPRB (GovernanceERC20): `Transfer`, `DelegateVotesChanged`, `DelegateChanged`.
- **Reconcile.** For every touched proposal, call `getProposal(id)` to get authoritative tallies and executed flags. Refresh settings via `getVotingSettings` / `multisigSettings`.
- **Numbering.** Assign `number` per plugin in `ProposalCreated` order, giving the slug `${processKey}-${n}`. This reproduces Aragon's `GCP-1` style. Verify against the proxy, and alert if they diverge.
- **Process metadata.** Each plugin's name and key (`General Circle` / `gcp`) are expected to come from plugin metadata (OSx 1.4 plugin metadata URI; **verify** the getter). Fall back to a static config map in `wrangler.jsonc` vars.
- **Fast path.** `POST /internal/reindex?proposal=…` (secret-protected) or an RPC method lets the site's phase-3 voting UI request an immediate refresh after a transaction.

### 2.2 Aragon proxy adapter (optional)

- `src/sources/aragon/proxy.ts` targets `https://app.aragon.org/api/backend/v2`. It is used **only from cron, never on the request path**.
- Every response is parsed with Zod. Any failure means "skip enrichment" and never breaks indexing.
- It is gated by `ARAGON_PROXY_ENABLED` and sends an identifying `User-Agent` (generic, no personal data). Its uses are:
  1. Backfilling and cross-checking.
  2. Decoded actions. Long term, decode ourselves with artifacts-hub ABIs plus Sourcify, and fall back to raw calldata.
- If Aragon publishes a supported API, or opens `aragon-domain` / Envio access, swap it in behind the same adapter interface.

### 2.3 Other sources

- **Snapshot:** keep the GraphQL client. Closed proposals are immutable, so store them in D1 once and only poll `state: active/pending`. Votes go to the `votes` table with `source='snapshot'`.
- **ENS:** use viem's `getEnsName` / `getEnsAvatar` (universal resolver). Store one KV key per address (`ens:<addr>`, 24 h TTL) instead of one blob, and refresh only for addresses that appear in the member set. This also replaces the placeholder keccak code.
- **Hats:** keep the existing subgraph source, but set `HATS_TREE_ID` and cache it in D1/KV via cron.
- **Governance docs:** keep the existing workflow. Fix B5, and add frontmatter fields such as `governs` and `enactedBy` that link docs to bodies and proposals.

---

## 3. Normalised domain model (shared with the site)

Define the schemas once with Zod (`src/domain/schemas.ts`) and export them from the package (`"exports": { "./schema": "./src/domain/schemas.ts" }`). The site then imports the exact types the API emits.

```ts
Body        { slug, name, kind: 'admin'|'multisig'|'tokenVoting'|'snapshot'|'spp',
              source: 'aragon'|'snapshot', address?, chainId?, settings: KindSpecificSettings,
              powers: { scope: 'unrestricted'|'conditioned'|'none', description, conditionAddress? },
              memberCount, links: { aragon?, snapshot?, etherscan? } }

Proposal    { slug /* 'gcp-1', 'snapshot-16' */, id /* chain hash or snapshot id */, body: BodySlug,
              source, number, title, summary, bodyHtml /* sanitised */, author, createdAt,
              startDate, endDate, status: ProposalStatus, result: KindSpecificTally,
              actions: DecodedAction[], executed: { at?, tx? }, links }

ProposalStatus = 'pending'|'active'|'accepted'|'rejected'|'executable'|'executed'|'expired'|'vetoed'
                 // computed server-side per kind (status.ts); the vocabulary matches gov-ui-kit's

Vote        { proposal, voter, choice, weight, at, tx?, source }
Member      { address, ens?, avatar?, memberships: [{ body, role: 'admin'|'signer'|'holder', votingPower? }],
              roles: HatRef[], stats: { votes, proposals } }
Permission  { where, who, permissionId, permissionName, condition?, grantedAt, tx }
```

Status rules live in `src/domain/status.ts` and are unit-tested with fixtures:

- **Token voting:** support = yes / (yes + no) > `supportThreshold`; participation = (yes + no + abstain) / totalVotingPower at the snapshot block ≥ `minParticipation`; early execution is allowed when `earlyExecution` is on. Then apply `executed` and the end date.
- **Multisig:** approvals ≥ `minApprovals` and still within the window → `executable`; then `executed`.
- **Admin:** executes at creation → `executed`.
- **Snapshot:** map `state` plus the winning choice (the logic in today's site loader moves here).

---

## 4. HTTP surface

Everything goes through one `OpenAPIHono` app. All public routes are `GET`/`HEAD`, read-only, served **from D1/KV only** (never synchronously from upstream), versioned under `/v1`, and cacheable.

| Route | Notes |
|---|---|
| `GET /v1/dao` | identity (ENS text records), address, contracts, body summaries |
| `GET /v1/bodies`, `/v1/bodies/{slug}` | bodies with settings and powers |
| `GET /v1/bodies/{slug}/members` | paged |
| `GET /v1/permissions` | permission graph (`?where=&who=`) |
| `GET /v1/proposals` | `?body=&source=&status=&cursor=&limit≤50` |
| `GET /v1/proposals/{slug}`, `/v1/proposals/{slug}/votes` | |
| `GET /v1/members`, `/v1/members/{addressOrEns}` | aggregated across Aragon, Snapshot and Hats |
| `GET /v1/token` | SPRB supply and holder distribution |
| `GET /v1/activity` | cursor feed of proposal and vote events |
| `GET /v1/agreements[/{id}]`, `/v1/policies[/{id}]`, `/v1/roles[/{hatId}]`, `/v1/groups[/{id}]` | existing, revalidated |
| `GET /v1/health`, `/v1/openapi.json`, `/v1/docs` | docs via `@scalar/hono-api-reference` (pinned) |
| `GET /dao.json`, `/daoip2/*` | DAOIP-2 **views** generated from the same tables |
| `/api/v1/*` | 308 → `/v1/*` for one release, then removed |
| `/mcp` | read-only MCP tools backed by the same repositories |
| `POST /webhook/github` | HMAC-verified (existing logic) |
| `POST /internal/*` | not routed on the public hostname (see §5) |

Conventions:

- Errors use one envelope, `{ error: { code, message } }`, with `application/problem+json`.
- Cursor pagination is opaque base64 of `(createdAt,id)`.
- Addresses are validated with viem `isAddress`, normalised with `getAddress`, and the regex is in the OpenAPI schema.
- `ETag` is a hash of the payload, and `If-None-Match` returns 304.

---

## 5. Security design

**Middleware order (all routes):**

1. `requestId()`
2. Rate limiting: Workers `ratelimits` binding keyed on `CF-Connecting-IP`, with separate buckets for `/v1/*` (e.g. 300/min), `/mcp` (60/min) and `/webhook` (by GitHub hook id). Back this with a Cloudflare **WAF rate-limit rule** on the custom domain, because the binding is per-colo and approximate.
3. `secureHeaders()` from `hono/secure-headers`: CSP `default-src 'none'; frame-ancestors 'none'` for JSON; a dedicated, nonce-based CSP for `/v1/docs`; HSTS, nosniff, `Referrer-Policy`, CORP.
4. `bodyLimit()` on POST routes (webhook 1 MB).
5. `timeout()` at 15 s.
6. `app.onError` logs `{ requestId, path, err }` and returns the generic envelope with no stack or upstream detail. `app.notFound` returns a JSON 404.

**CORS:**

- Public read routes: `Access-Control-Allow-Origin: *` with **no credentials**. The data is public and no ambient authority is exposed, so this is the correct and safe setting.
- Future credentialed routes (members tier): exact allowlist (`governance.superbenefit.dev`, `governance.superbenefit.org`, `localhost:4321` in dev only), plus `credentials: true` and `Vary: Origin`.

**No request-time upstream calls:**

- Handlers read D1/KV only; cron and workflows write. This removes S2 entirely.
- On a cold miss, return `503` with `Retry-After` and enqueue a refresh using a single-flight KV lock. Never fan out upstream per request.
- Response caching: `Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=600` on lists, and long `max-age` on closed proposals. Use `caches.default` (works on the custom domain).

**Secrets and internal routes:**

- Constant-time compare with `crypto.subtle.timingSafeEqual` on equal-length digests (HMAC both sides).
- Move `/internal/refresh` off the public fetch path. Expose `refresh()` / `reindex()` as **RPC methods** on the `WorkerEntrypoint`, callable only via service binding from the site or ops Workers. If an HTTP trigger is still wanted, protect it with **Cloudflare Access** (service token) *and* the secret.
- Secrets live only in `wrangler secret`: `ETH_RPC_URL` (keyed provider), `GITHUB_TOKEN` (fine-grained, read-only, `contents:read` on `superbenefit/governance` only), `GITHUB_WEBHOOK_SECRET`, `INTERNAL_SECRET`. Validate presence at startup with a Zod `EnvSchema`, and fail closed with 503 if anything is missing.

**Upstream hardening:**

- Wrap every outbound `fetch` with a timeout, `Content-Length` and size caps (e.g. 2 MB, IPFS 512 KB), and Zod validation of the response.
- Retry idempotent calls with jittered backoff, at most 3 times.
- Fetch IPFS through a pinned list of gateways. Verify the CID format and treat the content as untrusted.
- **HTML sanitisation:** proposal bodies are rendered from markdown to HTML server-side with `marked`, then run through a strict allowlist sanitiser that works in Workers (no DOM). Clients receive only sanitised HTML (plus raw markdown for MCP).

**Supply chain:**

- Pin the Scalar version.
- Commit the lockfile; enable Dependabot/Renovate and `npm audit` in CI.
- Vendor ABIs at a pinned artifacts-hub commit.

**Auth tiers (future, keep the design):**

- *open* is all of today's routes.
- *public* and *members* use a **SIWE session from `sb-auth`** (Better Auth at `auth.superbenefit.org`, already deployed). Prefer a short-lived JWT from Better Auth's JWT plugin, verified here against its JWKS with `jose` (cache the keys). Alternatively, use a service binding to `sb-auth` for session lookup.
- *members* = the address is in any Aragon body (from D1).
- Members-tier routes would include `POST /v1/ipfs/pin` for proposal drafts (so no Pinata key reaches the browser), draft storage, and notifications. **On-chain votes never go through the server.**

---

## 6. Code structure

```
src/
  index.ts                 # WorkerEntrypoint: fetch → app.fetch, scheduled → jobs, RPC methods
  app.ts                   # OpenAPIHono, middleware, route registration, onError/notFound
  env.ts                   # Zod EnvSchema + typed bindings (generated via `wrangler types`)
  middleware/              # rateLimit.ts, cache.ts, etag.ts, problem.ts
  routes/
    v1/{dao,bodies,proposals,members,permissions,token,activity,docs,roles,groups}.ts   # createRoute()
    daoip2/                # views over the same repositories
    webhook.ts
  domain/
    schemas.ts             # exported to governance-site
    status.ts              # per-kind status computation
    slugs.ts
  sources/
    aragon/{client.ts, abis/, indexer.ts, proxy.ts, metadata.ts, decode.ts}
    snapshot/, ens/, hats/, github/
  store/                   # D1 repositories (typed), KV helpers
  jobs/                    # cron dispatcher (gates per source), workflows (doc sync)
  mcp/                     # tools call store/ only
migrations/
  0002_aragon.sql          # plugins, proposals, votes, memberships, permissions, chain_cursors, ens
test/
  fixtures/aragon/*.json   # real responses captured 2026-12-01
  *.test.ts                # vitest + @cloudflare/vitest-pool-workers
```

Dependencies:

- Add `viem`, `marked` plus a Workers-safe sanitiser, `jose` (later), and `vitest` with `@cloudflare/vitest-pool-workers`.
- Bump `agents` (0.6 → current 0.34) and `@scalar/hono-api-reference` (0.9 → 0.12), and actually use it.
- Keep `hono` 4.13, `@hono/zod-openapi` 1.6 and `zod` 4.

---

## 7. Migration plan

**Phase A: stabilise (about 1–2 days)**

- Fix the 26 type errors and add `type-check` to CI.
- Set the compatibility date to current and generate `env.d.ts` with `wrangler types`.
- Replace the RPC: keyed provider secret plus publicnode fallback. Set the SPRB v2 address.
- Fix the members route so it reads from cache only (S2), and fix the GOVERNANCE.md key (B5).
- Add the middleware stack (§5), `onError`, and the pinned Scalar docs.

**Phase B: Aragon indexing**

- `0002_aragon.sql`, the viem indexer, the status rules and the proxy adapter (flagged).
- Backfill from block 26329757 and compare against the fixtures and the live proxy.

**Phase C: the /v1 API**

- `createRoute` definitions with request and response schemas, and a generated OpenAPI spec.
- Unified proposals (Aragon + Snapshot), members aggregation, and the permissions graph.
- DAOIP-2 views over the same data; `/api/v1` redirects.
- Export `./schema` for the site.

**Phase D: site integration**

- Site build loaders switch to `/v1`.
- Add a service binding from `governance-site`.
- Add a deploy hook fired by the indexer when proposals change: GitHub `repository_dispatch`, using a token with `actions:write` on governance-site only.

**Phase E: hardening and ops**

- WAF rate-limit rule.
- Alerts: indexer lag > N blocks, proxy divergence, cron failures (Workers Logs plus a health endpoint exposing `lastIndexedBlock`).
- Load test a cache-miss storm.

**Phase F (later): auth tiers and write-adjacent endpoints** for the interactive UI.

### Testing

- Unit tests: status rules (fixture-driven), slug numbering, event decoding, sanitiser.
- Integration tests: route tests with Miniflare D1 seeded from fixtures; OpenAPI snapshot test; contract test that the site's loaders parse the server's responses.
- Security tests: CORS headers, CSP on docs, 429 behaviour, webhook signature failure, internal routes unreachable on the public hostname, and that no route makes an upstream call (mock `fetch` throws during route tests).
