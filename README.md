# Governance Server

SuperBenefit's governance server: a Cloudflare Worker that syncs the `sb.dao.eth` Aragon DAO from Ethereum into D1 and serves it as a read-only, DAOIP-2 compliant API.

The design is in [docs/PLAN.md](docs/PLAN.md), the single source of truth. This repository is being built in the plan's §9 order; for now it holds the scaffold: the Worker configuration, the D1 schema and the test setup.

## Layout

| Path | Contents |
|---|---|
| `src/index.ts` | Worker entry point: `fetch` (API) and `scheduled` (sync) |
| `src/api/` | One module per DAOIP-2 resource |
| `src/sync/` | `sync()` and its parts: RPC, logs, discovery, apply, archive, IPFS, ENS |
| `src/db/` | D1 access |
| `abi/` | Trimmed Aragon ABIs |
| `data/` | Bundled static data (legacy Snapshot export) |
| `scripts/` | One-off local scripts |
| `migrations/` | D1 migrations (`governance-db`) |
| `test/` | Vitest tests, run inside the Workers runtime; `test/fixtures/aragon/` holds real Aragon API responses |

## Development

```bash
npm install
npm run typecheck   # checks worker-configuration.d.ts is current, then tsc
npm test            # Vitest in the Workers runtime, with the migrations applied
npm run build       # bundles the Worker without deploying
npm run openapi     # regenerates openapi.json from the route schemas
npm run export-snapshot  # one-off: re-exports the retired Snapshot space to data/snapshot.json
npm run dev         # local Worker with a local D1
npm run db:migrate:local
```

After changing `wrangler.jsonc`, run `npm run cf-typegen` and commit `worker-configuration.d.ts`.
After changing a route or its schema, run `npm run openapi` and commit `openapi.json`, which `/api/v1/openapi.json` serves; CI fails when it is stale.
`data/snapshot.json` is the retired Snapshot space (`superbenefit.eth`: 16 proposals, 101 votes), written by `scripts/export-snapshot.ts` against Snapshot's GraphQL API and never edited by hand; running the script again reproduces it byte for byte. The Worker serves it from the bundle as the `1-L` … `16-L` proposals and their votes, and never calls Snapshot.

The Worker has no secrets. Its configuration is the plain `vars` in `wrangler.jsonc`; list values (`RPC_URLS`, `IPFS_GATEWAYS`) are comma-separated, in order of preference.
