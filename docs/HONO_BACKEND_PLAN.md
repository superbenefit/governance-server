# Governance Server: Hono Backend Plan

Status: **proposal**, researched 2026-12-01.

Goal: **rewrite** `governance-server` as a proper, secure Hono app on Cloudflare Workers that is **the single backend for governance-site**. It aggregates and normalises:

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
| B1 | `ETH_RPC_URL=https://cloudflare-eth.com` is the **legacy public** endpoint, which Cloudflare has deprecated. It answers `{"code":-32046,"message":"Cannot fulfill request"}`. Cloudflare's Web3 gateway product is closed to new sign-ups and not enabled on this account (DATA_INGESTION.md §1). | Cloudflare docs, plus the error body returned by the server. The live `/members` returning `[]` is caused by B2, not B1. |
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

**Decision: rewrite from scratch.** The existing server was a proof of concept. None of its source code is carried over; the audit above is kept only as a list of mistakes not to repeat.

What we keep:

- **Infrastructure:** the Cloudflare resources (D1 `governance-db`, KV namespaces, R2 bucket, the `governance-server` Worker name and its custom domains).
- **Ideas, reimplemented:**
  - HMAC-verified GitHub webhooks with delivery-id replay protection
  - a stateless per-request MCP server
  - Workflow-based sync of the governance repo
  - parameterised D1 access
  - the tiered auth model

---

## 2. Data-source strategy

**See [DATA_INGESTION.md](DATA_INGESTION.md) for the full design.** Summary:

- **D1 (`governance-db`) is the system of record.** It exists but is still empty, because no migration has been applied. All serving reads come from D1, or from static builds, caches and exports derived from it.
- **Multiple ingestors write into it**, each optional:
  - the chain indexer (finalized blocks; records are born `verified`)
  - the Aragon API (records start `unverified`)
  - IPFS (hash-verified, archived to R2)
  - Snapshot (archive)
  - the governance repo
  - later, manual admin entry
- **An independent verifier** proves *correctness* (field-by-field against contract reads) and *completeness* (gap-free block-range `coverage` per contract), using at least two independent RPC providers.
  - On-chain fields: the chain wins, and every correction is logged in `discrepancies`.
  - Weekly: full rebuild and diff.
- **Call budget:** every upstream call must be caused by something: a new finalized epoch, an on-chain event, a new CID, a viewer, or a scheduled integrity check. Expect roughly 1.5k–9k RPC calls/month in total (DATA_INGESTION.md §8).
- **Verification evidence is stored and displayed** on every record: block, block hash, tx and log index, and the providers that agreed. There is also a dataset banner ("verified through block N") and a `/governance/verification` page.
- **When a source fails, verification or freshness lags visibly.** Serving never stops (degradation matrix in DATA_INGESTION.md §2).
- **Providers:** two keyed RPC providers from different companies (primary + verification partner), keyless fallbacks, and Etherscan for the weekly rebuild. Cloudflare's Web3 gateways are **not available** on this account and are closed to new sign-ups. IPFS: R2 archive first, then our own dedicated Pinata gateway, then public Pinata gateways.
- **ENS:** one KV key per address. **Hats:** cached via cron. **Governance docs:** the existing workflow (fix B5).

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

## 7. Rewrite plan

Develop the new server on a branch, in a fresh `src/` tree (the old `src/` and `migrations/` are deleted in the first commit). The old Worker stays deployed until the new one reaches parity on the routes the site uses, then the same Worker name is deployed over it. There are no external consumers to break besides the current site, which only uses Snapshot proposals.

**Step 1: skeleton (about 1–2 days)**

- Fresh `package.json`, current `compatibility_date`, `wrangler types`, strict TypeScript, ESLint, vitest + `@cloudflare/vitest-pool-workers`, and CI (type-check, test, `wrangler deploy --dry-run`).
- `OpenAPIHono` app with the full middleware stack (§5), the error envelope, `/v1/health`, and pinned Scalar docs.
- `env.ts` Zod validation of bindings and secrets.

**Step 2: data store**

- New migrations from `0001`. D1 is empty (the old migration was never applied), so there's nothing to migrate.
- Records with provenance and verification columns, plus `observations`, `coverage`, `verification_runs`, `discrepancies`, and the document tables.
- A `store/` repository layer, the only module that touches SQL.

**Step 3: network layer**

- `net/`: provider pool, per-provider token buckets and circuit breakers, multicall/batch transport, timeouts, size caps, and call metrics.
- Then a probe Worker run from a preview deployment to confirm the provider choices from Cloudflare's network.

**Step 4: ingestors and verifier** (DATA_INGESTION.md)

- Chain indexer, IPFS archiver, Aragon enrichment, Snapshot archive import, and the governance-repo Workflow.
- Incremental and weekly verification.
- Backfill from block 26329757, then check against `test/fixtures/aragon/`.

**Step 5: /v1 API + MCP**

- `createRoute` definitions for §4.
- DAOIP-2 views, if still wanted.
- MCP tools over `store/`.
- Export `./schema` for the site.

**Step 6: cut-over**

- Deploy over the old Worker.
- Register the GitHub webhook.
- Add the WAF rate-limit rule and alerts (indexer lag, discrepancies, breaker open, call-budget overrun).

**Later: auth tiers and write-adjacent endpoints** for the interactive UI.

### Testing

- Unit tests: status rules (fixture-driven), slug numbering, event decoding, sanitiser.
- Integration tests: route tests with Miniflare D1 seeded from fixtures; OpenAPI snapshot test; contract test that the site's loaders parse the server's responses.
- Security tests: CORS headers, CSP on docs, 429 behaviour, webhook signature failure, internal routes unreachable on the public hostname, and that no route makes an upstream call (mock `fetch` throws during route tests).
