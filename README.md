# Governance Server

SuperBenefit's governance server: a Cloudflare Worker that syncs the `sb.dao.eth` Aragon DAO from Ethereum into D1 every 12 hours, loads the governance repository's documents and cell files on every push, reads each cell's members from its Safe, and serves it all as a read-only, [DAOIP-2](https://github.com/metagov/daostar/blob/main/DAOIPs/daoip-2.md) compliant JSON API.

The API is at `https://governance.superbenefit.org/api/v1`, and the daoURI is `https://governance.superbenefit.org/api/v1/dao`. The governance site ([governance-site](https://github.com/superbenefit/governance-site)) reads it through a service binding.

The design is in [docs/PLAN.md](docs/PLAN.md). Agent instructions are in [AGENTS.md](AGENTS.md).

## API

All routes are GET (HEAD is answered too) and read D1 only.

| Route | Contents |
|---|---|
| `/api/v1/dao` | The daoURI document, linking every document below |
| `/api/v1/members` | Members of each governance body |
| `/api/v1/proposals` | Aragon proposals and the retired Snapshot space's proposals |
| `/api/v1/proposals/{slug}` | One proposal with its full description, decoded actions and, once archived, its activity |
| `/api/v1/activity` | Votes, approvals and executions of archived and Snapshot proposals |
| `/api/v1/contracts` | The DAO's contracts |
| `/api/v1/governance.md` | The governance repository's GOVERNANCE.md, then the governance bodies and their permissions, in Markdown |
| `/api/v1/bodies` | Each governance body with its settings and permissions |
| `/api/v1/status` | Sync health, document loading, untyped proposals and daoURI registration |
| `/api/v1/documents` | The governance documents (agreements, policies, proposal templates, guides) from the governance repository, in Markdown |
| `/api/v1/cells` | Every cell with its account, members and what it belongs to |
| `/api/v1/cells/{slug}` | One cell's own DAOIP-2 document, with `/members`, `/member-of` and, for a cell with its own governance repository, `/documents` |
| `/api/v1/cells/schema.json` | The JSON Schema of a cell file |
| `/api/v1/openapi.json` | The OpenAPI document, generated from the route schemas |

Every response carries CORS `*` and `Cache-Control: public, max-age=60, stale-if-error=86400`.

`POST /api/v1/hooks/github` receives the governance repository's push webhook. On a push to `main` the Worker loads that commit's documents and cell files and reads the cells' accounts, and when something changed it asks the governance site to rebuild through its deploy hook. The cron run loads `main` too, in case a delivery is missed.

## Layout

| Path | Contents |
|---|---|
| `src/index.ts` | Worker entry point: `fetch` (API) and `scheduled` (sync) |
| `src/first-load.ts` | The Workflow that fills the tables once, on demand |
| `src/api/` | One module per route |
| `src/sync/` | `sync()` and its parts: RPC, logs, discovery, apply, archive, IPFS, ENS |
| `src/documents/` | Loading the governance documents, and the GitHub webhook |
| `src/cells/` | Cell files and each cell's members |
| `abi/` | Trimmed Aragon ABIs and the mainnet address book |
| `data/snapshot.json` | The retired Snapshot space (`superbenefit.eth`), served as the `1-L` … `16-L` proposals |
| `.agents/skills/cell-setup/` | Agent skill for setting up cells |
| `scripts/` | OpenAPI generation, the cell file check, ABI vendoring and the one-off Snapshot export |
| `migrations/` | D1 migrations for `governance-db` |
| `test/` | Tests, and the stand-in for Ethereum, IPFS and GitHub they run against |

## Development

Node 26 (`.node-version`).

```bash
npm ci
npm run typecheck   # checks worker-configuration.d.ts is current, then tsc
npm test            # runs the tests, with no network and a local D1
npm run build       # bundles the Worker without deploying
npm run openapi     # regenerates openapi.json from the route schemas
npm run -s check-cell -- ../governance/cells/<slug>.md  # checks a cell file
npm run dev         # local Worker with a local D1
npm run db:migrate:local
```

After changing `wrangler.jsonc`, run `npm run cf-typegen` and commit `worker-configuration.d.ts`. After changing a route or its schema, run `npm run openapi` and commit `openapi.json`.

## Configuration and deploy

Its configuration is the plain `vars` in `wrangler.jsonc`: `RPC_URLS` and `IPFS_GATEWAYS` (comma-separated, in order of preference), `PUBLIC_URL` and `SITE_URL`, both `https://governance.superbenefit.org`, and `GOVERNANCE_REPO`, `superbenefit/governance`.

It needs two Worker secrets, and a deploy fails without them: `GITHUB_WEBHOOK_SECRET`, the secret of the governance repository's webhook (content type `application/json`, push events, URL `https://governance.superbenefit.org/api/v1/hooks/github`), and `SITE_DEPLOY_HOOK`, the URL of the governance site's Workers Builds deploy hook.

A cell with its own governance repository needs two more, both optional: `CELL_WEBHOOK_SECRET`, the secret of the webhook on that repository (same URL, content type and event), and `CELL_DEPLOY_HOOKS`, a JSON object of cell slug to the Workers Builds deploy hook of that cell's site, such as `{"aifs": "https://…"}`. Without them the cron still loads the repository every 12 hours.

A deploy doesn't apply D1 migrations and doesn't fill new tables. See the next section.

Workers Builds deploys the `main` branch and uploads a preview version for every other branch. Domains and routes are set in the Cloudflare dashboard: the API is reached through the Worker route `governance.superbenefit.org/api/*`, and the governance site's Worker serves every other path on that hostname.

## Releasing new tables or sources

When a change adds tables, or a new place to read data from, release it in this order. Put the code that loads the data in a pull request below the ones that serve it, so that the data can be checked before anything depends on it.

1. Note where the database is now, so it can be restored: `npx wrangler d1 time-travel info governance-db`.
2. Apply the migrations: `npx wrangler d1 migrations apply governance-db --remote`.
3. Merge the pull request that loads the data, and wait for its deploy.
4. Start the first load: `npx wrangler workflows trigger governance-first-load`. Its state and result are in `npx wrangler workflows instances describe governance-first-load latest`.
5. When it is complete, compare the row counts in its result with what you expect, and check that `/api/v1/status` shows no errors.
6. Merge the pull requests that serve the data, then the sites that read it.

The first load can also be started and followed on the Cloudflare dashboard's [Workflows page](https://dash.cloudflare.com/?to=/:account/workers/workflows), or through Cloudflare's API with `POST /accounts/{account_id}/workflows/governance-first-load/instances`. It takes a minute or two on a database that already has the DAO's history: it ends with a one-minute wait before it asks the sites to rebuild. From an empty database it reads the whole history from public Ethereum servers that limit requests, which took 14 minutes when it was last tried (2026-12-25). If a source doesn't answer, it tries again for about 5 minutes and then ends with an error that names what is missing. Start it again once the source is back. Running it on full tables changes nothing.
