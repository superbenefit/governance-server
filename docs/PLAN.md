# SuperBenefit Governance: System Plan

Status: **agreed**, 2026-12-08. This is the single plan for the governance server and the site that consumes it.

Research behind it is in `superbenefit/governance-site/.docs/research/` (`aragon-tooling.md`, `sb-dao-onchain.md`, `rpc-providers.md`, `chain-queries.md`). Where this plan and the research differ, this plan wins.

---

## 1. Goal

A public site that shows SuperBenefit's governance: its **structure**, **members** and **proposals**, next to the existing agreements and policies.

The server collects SuperBenefit DAO's governance data from the web (the chain through keyless public RPCs, IPFS metadata, and a static export of the retired Snapshot space), stores it in D1, and serves it through a read-only DAOIP-2 API. The site reads that API through a service binding and serves it. That is the whole system.

The site reads the server through Astro **live collections**: one loader module is the only site code that knows the server, so the server's internals can change without touching the pages.

### Requirements

| | Requirement |
|---|---|
| R1 | **Structure:** governance bodies (Admin, the two multisigs, token voting), their settings and who can do what. "Who can do what" includes grants to anyone (`ANY_ADDR`) and the state of permission conditions. |
| R2 | **Members** of each body (admins, signers, token holders), with ENS names. A token holder's **voting power** is their delegated votes, shown next to their balance and delegate. |
| R3 | **Proposals** from Aragon and from the retired Snapshot space, each with its **proposal type** (the DAOIP-4 categories the Proposal Policy adopts). An **open** proposal shows its basic information, who can vote, and a link to vote. A **finished** proposal shows its final record: outcome, final tally, votes or approvals, actions and metadata. |
| R4 | **Evidence:** every on-chain record links to its transaction and log on Etherscan and Blockscout. |
| R5 | **Act:** each Aragon proposal links to its page in the Aragon app, where voting happens for now. |
| R6 | **Documents:** the agreements, policies, proposal templates and guides of the governance repository, loaded into the server and served by the API; the site builds its pages from them. |
| R7 | **Public API:** the same data as a read-only, **DAOIP-2 compliant** API (DAOstar's "DAO API"), for the site and for any other DAO tool. |
| R8 | Pages render fully **without JavaScript**. |
| R9 | **Cells:** every cell of the DAO, set up or not, with its account and members, read from Ethereum, and the description its file in the governance repository gives. |

**Refresh:** the server collects data every 12 hours. There is no live data: nothing on the server or the site tries to be current between runs. Finished proposals are archived once and never change.

**Cost:** Workers Paid plan. No other paid service, no API keys.

**Out of scope for v1:** interactive voting/proposing, Hats roles, MCP, DAOIP-3 attestations, cryptographic proofs and in-browser validation.

---

## 2. Architecture

```
 Ethereum (keyless public RPCs) · IPFS gateways · ENS
        │  cron every 12 h: sync(), then refresh()
        │
        │   GitHub superbenefit/governance: push webhook,
        │   source archive of the pushed commit
        ▼
 governance-server   Worker: Hono + D1 · read-only JSON API /api/v1
        │            documents and cell files loaded on each push (cron as fallback)
        │  service binding (fetch); Workers Cache, max-age 60 s + stale-if-error
        │  deploy hook: rebuild the site when the documents or cells change
        ▼
 governance-site     Worker: plain Astro 7, own layouts (relaunch design)
                     live collections → governance pages rendered on request,
                     cached by Astro route caching (Workers Cache, up to 12 h;
                     archived and legacy proposals long-term)
                     agreements/policies prerendered at build time from
                     /api/v1/documents
```

Two Workers, one D1 database, one Cron Trigger, and one Workflow, which runs only when someone starts it (§4 First load). No KV, R2, Queues or Durable Objects. Two required secrets, both on the server: the governance repository webhook's secret and the site's deploy hook URL. Two optional ones do the same for the cells' own repositories (§4 Cells).

The **API is the contract** between the two. The site never reads D1 or the chain.

**The server is a DAO API.** It is structured the way DAOIP-2 / ERC-4824 describes a DAO: one entry document, the **daoURI**, that links to five resources: **members**, **proposals**, **activity log**, **contracts** and **governance**. The tables (§5), the API routes (§6) and the site's collections (§7) all follow those five resources. Everything SuperBenefit needs beyond the standard (bodies, voting power, outcomes, evidence) is carried as extra fields on the standard documents, which DAOIP-2 allows.

**Why a plain cron and not Workflows:** a normal run is a handful of outbound calls. The per-chunk cursor in D1 makes a run resumable and the next run is the retry, so durable steps would add a primitive without removing any code. The first load is a Workflow for another reason: a cron can't be run on demand, and a Workflow can, by someone signed in to the Cloudflare account, with no route added to the public API.

**Wrangler settings (server):** D1 binding, cron `0 */12 * * *`, `"cache": { "enabled": true, "cross_version_cache": true }` (Wrangler ≥ 4.107; without `cross_version_cache` every deploy empties the cache and with it the stale copies §8 relies on), `nodejs_compat`, `"observability": { "enabled": true }`, the Workflow `governance-first-load` under `exports`, `"workers_dev": false` with `"preview_urls": true` (the API is reached only through its route, whose zone rules don't cover a workers.dev address; preview versions keep their URLs), plain `vars`: `RPC_URLS`, `IPFS_GATEWAYS`, `PUBLIC_URL` (the server's own origin, for the absolute URIs in the daoURI document), `SITE_URL` and `GOVERNANCE_REPO` (`superbenefit/governance`), and `"secrets": { "required": ["GITHUB_WEBHOOK_SECRET", "SITE_DEPLOY_HOOK"] }`, so a deploy fails while either secret is missing (`CELL_WEBHOOK_SECRET` and `CELL_DEPLOY_HOOKS` are optional, so they are typed in `src/env.d.ts` instead). The service binding must use `fetch`, not RPC methods: Workers Cache only covers `fetch`.

---

## 3. The DAO

`sb.dao.eth` = `0x652Bfd63FE50Ea2F6D0163a7FAF1E8f21C2870CD`: Aragon OSx 1.4 on Ethereum mainnet, created at block 26,329,757.

| Body | Plugin | Address | Notes |
|---|---|---|---|
| Admin (`ADMIN`) | Admin 1.2 (EIP-1167 clone) | `0x2333d0fFd18B4672418b2649753CF04c11E7c6d2` | Each admin executes alone. Has no on-chain metadata, so its slug prefix is fixed in code. |
| General Circle (`GCP`) | Multisig 1.3 | `0x05e781bDa6365D97bF80bF053E39d9490D1e6020` | 3 of 6. |
| Operational Governance (`CELL`) | Multisig 1.3 | `0xEbfE24114B17c662181447AE7176063c09148bf7` | 2 of 2. |
| Community Governance (`SBP`) | TokenVoting 1.5 | `0x59e266D8d2715773ec640Dd7B1EDaC507929Efd8` | SPRB v2 token `0x55f4a38deB10823eBcd01433df4ed037733C2268`. Vote-replacement mode, 50% support, 10% participation. Its execute permission is limited by a condition contract (`0x4256…337e`, ExecuteSelectorCondition) that currently allows only `setMetadata`. |

Other addresses: PluginSetupProcessor `0xE978…B13f` (emits install, update and uninstall events for the DAO).

Facts the design depends on, verified against the deployed implementations' source and live calls:

- **Voting power is delegated votes** (`getPastVotes` at the proposal's snapshot block), not balance. The token self-delegates only on mint; it is transferable and the DAO can mint.
- **A plugin's setup events** (members, settings, token mints) are emitted in the *prepare* transaction, several blocks before the DAO grants it `EXECUTE_PERMISSION`.
- **The condition contract's state is mutable** by the DAO (`MANAGE_SELECTORS`), with its own events and no `Granted` event.
- `ANY_ADDR` holds `EXECUTE_PROPOSAL` on the three non-admin plugins: anyone can execute a proposal that has passed.
- TokenVoting emits a creator's `VoteCast` **before** `ProposalCreated` in the same transaction.
- Proposal ids are hashes, not counters. Numbering per slug prefix in creation order reproduces the Aragon app's slugs.
- Volume: 257 logs in 11 blocks from creation to block 26,580,818; 57 token holders.

ABIs are vendored from `aragon/artifacts-hub` at commit `8973f71` (Admin 1.2, Multisig 1.3, TokenVoting 1.5, DAO 1.4, GovernanceERC20, PluginSetupProcessor, ExecuteSelectorCondition), **trimmed to the events and functions this plan names**.

---

## 4. Sync (server)

One function, `sync()`, run by the cron every 12 hours.

1. **Pin** the `finalized` block `F` (number and timestamp). Every read in the run is at `F`, so there is nothing to handle for reorgs.
2. **Logs:** `eth_getLogs` from `cursor + 1` to `F`, filtered by address and by `topic0`:
   - the **watch list** (the DAO, installed plugins, their helper contracts such as the token, and condition contracts) for the events in the table below;
   - the **PluginSetupProcessor** for events whose indexed `dao` is ours.
   - Ranges start at 5,000 blocks and halve on a range error (Pocket's limit varies from 1,000 to 100,000 by backend).
   - Each range is fetched from one provider; if it fails, the next provider in `RPC_URLS` is tried.
   - If a chunk adds an address to the watch list (see "Discovery"), the same chunk is fetched again for that address before it is applied.
   - For each block that has logs, the block's timestamp is fetched once (`eth_getBlockByNumber`) and stored with its events; activities take their time from it.
   - Each chunk's decoded events and the new cursor are written in **one D1 `batch()`**, so they can never disagree. A long backfill spreads over several runs.
3. **Metadata:** fetch new IPFS CIDs (proposal, plugin and DAO metadata) once. The raw block is fetched (`?format=raw`), its SHA-256 is checked against the CID's multihash, and the dag-pb/UnixFS block is decoded. A file that is not a single block is recorded as undecodable and not fetched again. The verified content is stored as fetched in `metadata`. Proposal descriptions (the Aragon app writes HTML) are **sanitized when the proposal row is built**, against a tag allow-list, so only sanitized HTML ever reaches `proposals` and the API.
4. **Rebuild**, only if this run stored events or new metadata (or the stored `rebuild_version` is older than the code's): recompute the DAO row, plugins, members, permissions and **open** proposals from all stored events. Archived proposals and activities are not touched.
5. **Archive** (see "Archiving"), once the cursor has reached `F`. A run that is still backfilling skips it, so no proposal is archived before all its events are stored.
6. **Names:** resolve ENS names for new addresses with viem `getEnsName`, with `ccipRead: false` (`.eth` primary names do not need it, and it would let contracts choose URLs the Worker fetches). Names older than 7 days are refreshed, at most 20 names per run. The first load looks up every name that is due. The same lookup reads whether the address is a Safe, so that a member that is a shared account can be told from a person.
7. **Record** `last_run_at` and `last_error` (empty after a run without errors), and log one structured summary line.

### Events decoded

| Source | Events | Feeds |
|---|---|---|
| DAO | `Granted`, `Revoked`, `MetadataSet`, `Executed`, `NewURI` | permissions, admin members, DAO identity, execution evidence, the registered daoURI |
| PluginSetupProcessor | `InstallationPrepared`, `InstallationApplied`, `UpdateApplied`, `UninstallationApplied` | plugin list and watch list |
| Any plugin | `ProposalCreated`, `ProposalExecuted`, `MetadataSet`, `TargetSet`, `Upgraded` | proposals, settings |
| Multisig | `Approved`, `MembersAdded`, `MembersRemoved`, `MultisigSettingsUpdated` | approvals, members, settings |
| TokenVoting | `VoteCast`, `VotingSettingsUpdated`, `VotingMinApprovalUpdated` | votes, settings |
| Token | `Transfer`, `DelegateChanged`, `DelegateVotesChanged` | balance, delegate, voting power |
| ExecuteSelectorCondition | `SelectorAllowed`, `SelectorDisallowed` and its native-transfer events | condition state |

### Discovery

The watch list is derived from the events themselves, starting from the DAO and the PluginSetupProcessor at the DAO's creation block:

- `InstallationPrepared` names the plugin, its helper contracts and its plugin repo and version. The plugin and helpers join the watch list **from that block**, which is the block their setup events are in.
- A condition contract joins when a `Granted` event names it. Its own events can predate that grant (they are emitted in the plugin's prepare transaction), so its logs are back-filled from the DAO's creation block.
- The plugin repo and version are looked up in the vendored artifacts-hub address book. A known build is decoded; an unknown one is listed on `/api/v1/status` as unsupported.
- A plugin is **installed** from `InstallationApplied` to `UninstallationApplied`. Uninstalled plugins keep their history and are labelled as such.
- `UpdateApplied` or `Upgraded` to a build we have no ABI for marks the plugin unsupported from that block.

### Derived data

- **Admins:** holders of `EXECUTE_PROPOSAL` on the Admin plugin (`Granted`/`Revoked`).
- **Signers:** `MembersAdded` minus `MembersRemoved`.
- **Token members:** every address with a balance or votes. `weight` is the latest `DelegateVotesChanged.newBalance`; `balance` comes from `Transfer`; `delegate` from `DelegateChanged`.
- **Permissions:** `Granted` minus `Revoked`, keeping the grant transaction. The `ALLOW_FLAG` condition value means "no condition". `ANY_ADDR` is stored as such and presented as "anyone". Each condition contract's current state (allowed selectors) is kept with the permission it guards.
- **Settings:** the latest settings event per plugin.
- **Open proposals:** from `ProposalCreated` and the proposal's metadata: title, summary, description, proposer (the event's `creator`), start and end dates, actions, proposal type, and the creation transaction and log index.

### Archiving

A proposal is **open** until it is finished. On each run, a proposal that has been executed, or whose end date is before `F`'s timestamp, is **finished**. Its final record is computed once and written, with its activities, in one D1 `batch()`. After that it is never recomputed: no later run or rebuild changes it.

A finished proposal waits until its own metadata and its plugin's metadata (which sets the slug prefix; the Admin plugin has none) are stored, so a pending IPFS fetch never freezes into the record. Metadata recorded as undecodable does not hold it back: the proposal is archived without it, and with the plugin's address as prefix if the plugin's metadata is the undecodable one.

Until it is archived, a finished proposal keeps status `OPEN` in the API. The site shows a proposal whose end date has passed as "Voting ended, final record pending" (§7).

| Plugin | Outcome | Final tally |
|---|---|---|
| Admin | Always `EXECUTED`: it executes in the same transaction that creates the proposal, so it is archived on the first run that sees it. | none |
| Multisig | `EXECUTED` if `ProposalExecuted` was emitted, otherwise `EXPIRED`. | approvals from the `Approved` events, against the `minApprovals` in force when the proposal was created |
| TokenVoting | `EXECUTED` if `ProposalExecuted` was emitted by the time it is archived. Otherwise `ACCEPTED` (passed, not executed) if `hasSucceeded`, else `REJECTED`. `ACCEPTED` is final: an execution after archiving is not recorded. | from `getProposal` |

- TokenVoting's outcome and tally are not derivable from events alone, so archiving a TokenVoting proposal makes one read at `F`: `getProposal` and `hasSucceeded`. Admin and Multisig need no reads.
- **Activities** written with the record: one per creation, vote or approval, and execution, each with its transaction and log index, keyed to the proposal by `(plugin, proposal_id)`. Every vote is kept; the one that counts is the latest per voter (vote-replacement mode allows re-voting). Activities are matched to their proposal after all its events are read, so event order within a transaction does not matter.
- Numbering is per slug prefix, in creation order (`GCP-1`, `SBP-1`, `ADMIN-1`, …), matching the Aragon app's slugs; plugins that share a prefix share one sequence. A plugin's prefix is its metadata's `processKey` when that is 1 to 64 letters and digits; otherwise, and while the metadata is pending, it is the plugin's address. An archived proposal's slug is permanent. The rebuild numbers open proposals in the same per-prefix sequence, counting archived proposals. The Aragon app URL is `https://app.aragon.org/dao/ethereum-mainnet/sb.dao.eth/proposals/{SLUG}`.

### Proposal type

SuperBenefit's Proposal Policy adopts the DAOIP-4 categories, so every proposal carries one of DAOIP-4's types: `treasury/grant`, `treasury/budget`, `treasury/investment`, `treasury/other`, `protocol/small-change`, `protocol/major-change`, `protocol/other`, `metagov/small-change`, `metagov/major-change`, `metagov/delegate-governance`, `metagov/spinout`, `metagov/merger`, `metagov/other`.

Nothing on chain records the type, so it is resolved in this order and the source is kept:

1. **Declared** by the proposer: a line `Proposal type: <type>` in the proposal's description (any case, anywhere in the text, read from the verified metadata before sanitizing). The first such line wins. It is visible to voters in the Aragon app. A value outside the list is ignored and reported on `/api/v1/status`.
2. **Derived** from the decoded actions, by the first rule that matches:

   | Actions include | Type |
   |---|---|
   | plugin install, update or uninstall; `grant`/`revoke` (other than the Admin plugin's `EXECUTE_PROPOSAL`); an upgrade; a condition change (`allowSelectors`, …) | `metagov/major-change` |
   | member or admin changes; multisig or voting settings; `setMetadata`; `setDaoURI` | `metagov/small-change` |
   | token `mint`, an ERC-20 transfer, or a call carrying ETH | `treasury/other` |
   | anything else, or no actions | none |

3. **None:** the field is omitted, and the proposal is listed on `/api/v1/status` as untyped so it can be given a declaration next time.

Admin proposals have no description and are always derived. Legacy Snapshot proposals follow the same order (a declaration line in their text, otherwise no type) and are never reported as untyped.

**Templates.** The governance repository holds one proposal template per DAOIP-4 category under `proposals/templates/` (treasury, protocol, metagovernance), built on DAOIP-4's template sections. Each starts with a `Proposal type:` line set to the category's commonest type (`treasury/grant`, `protocol/small-change`, `metagov/small-change`) with the category's other types listed beneath it on a line that begins `Other types:`, to swap in, so a proposal written from a template is always typed. The Proposal Policy links to them, and the site renders them with the other documents (§4 Documents).

### Providers

`RPC_URLS` is an ordered list of keyless providers. Measured 2026-12-07:

| Provider | Logs | State |
|---|---|---|
| PublicNode (`ethereum-rpc.publicnode.com`) | last ~10,000 blocks only | ~100 blocks behind head |
| Pocket (`eth.api.pocket.network`) | full history; range limit varies; 60 requests a minute (2026-12-25) | archive |
| MEV Blocker | full history; 10,000-block ranges | archive |
| BlockPI | full history; 5,000-block ranges | 128 blocks behind head |

- Every call goes to the first provider in the list that can serve it; on a failure the next one is tried.
- **Logs:** a 12-hour run covers about 3,600 blocks, within PublicNode's window. Older ranges (the backfill, or catching up after missed runs) go to Pocket, MEV Blocker or BlockPI.
- **Pin and reads:** PublicNode first. `F` is about 66 blocks behind head, close to PublicNode's state window, so a "state unavailable" error falls back to Pocket, then MEV Blocker.
- Every outbound call has a timeout and a response size cap, and every response is Zod-validated before use. A `null` result is treated as "unavailable", never as "empty".

`IPFS_GATEWAYS` is an ordered list: `ipfs.filebase.io`, then `gateway.pinata.cloud` (ipfs.io and dweb.link do not serve server-side requests). The hash check makes the gateway untrusted.

### Documents

`ingestDocuments()` loads the governance repository's published documents into D1 (R6). It is the first step of `refresh()` (`src/cells/refresh.ts`), which then reads the cells (Cells, below) and asks the site to rebuild if something changed.

- **Triggers:** the repository's webhook (`POST /api/v1/hooks/github`, `push` events) loads the pushed commit of `main`; the `ping` GitHub sends when the webhook is created loads `main`. Each cron tick also loads `main`, after `sync()`, as the fallback for a missed delivery. The webhook checks GitHub's `X-Hub-Signature-256` HMAC against `GITHUB_WEBHOOK_SECRET`, answers at once and loads after the response (`ctx.waitUntil`).
- **Source:** one download of GitHub's documented source archive (`https://github.com/<repo>/archive/<sha>.tar.gz`, or `refs/heads/main.tar.gz`), keyless, with a timeout and a 10 MB cap. The commit comes from the archive's pax header.
- **Published set:** `index.md`, `agreements/**`, `policies/**`, `proposals/templates/*.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md` and `GOVERNANCE.md`, without `readme.md` files (maintainer notes). `GOVERNANCE.md` is served at `/api/v1/governance.md` (§6 Compliance rules, "Governance document") and left out of `/api/v1/documents`, so the site does not render it. Each needs YAML front matter with a `title`; one invalid document fails the load.
- **Write:** when the set's SHA-256 differs from the stored one, all rows are replaced in one `batch()`, so the API always serves one commit. Then the `documents` cache tag is purged (`ctx.cache.purge`) and the site's build is marked as due. `requestSiteBuilds()` (`src/documents/builds.ts`), the last step of `refresh()`, calls the site's Workers Builds deploy hook (`SITE_DEPLOY_HOOK`) and clears the mark, so the site rebuilds from the new set. A hook call that fails stays pending and is retried by the next run.
- **Failure:** the last good set stays; the error is recorded in `sync_state.documents_error` and shown on `/api/v1/status`. One log line per load.

### Cells

A cell is a member of the DAO that is itself a group (R9). Cells come from two places, and one cell is one account:

- **Detected:** the current signers of Operational Governance (the installed plugin whose slug is `CELL`), from the synced `members`. Nothing has to be done for a cell to be listed.
- **Cell files:** `cells/<slug>.md` in the governance repository, whose front matter is defined once, in `src/cells/schema.ts`: `title`, `description`, `account` (CAIP-10, checksummed), `members.source`, `members.cells`, `hosting` (`hosted` or `self`), `daoURI` for a self-hosted cell, `repo`, `website`, `avatar`, `issue`. The Markdown after it is a longer description. Unknown keys are refused.

**Loading files.** The files are in the archive `ingestDocuments()` already downloads, and are stored before the documents and apart from them (`src/cells/files.ts`), so a wrong cell file can't hold up the documents and a wrong document can't hold up the cells. Files are read one by one. One that is not valid, or uses a slug or account another cell has, keeps its last good version, and its error is stored in `cell_repositories.file_errors`. A change to any cell marks the site's build as due, because its Cells page is cached until then.

**Reading members.** `syncCells()` (`src/cells/sync.ts`) runs after the files are loaded, and after `sync()` on the cron. For every cell's account, at one finalized block, it calls `getOwners()` and `getThreshold()`: a Safe's owners are the cell's members. An account that does not answer as a Safe has no member list and still needs setting up. It also reads the `daoURI` text record of the account's ENS name (DAOIP-6), and the name and description in a self-hosted cell's own document. An account that can't be read keeps its last good read and records the error; when no block can be read at all, every account does. A cell whose account has never been read says so in its `error`, with the reason, and is listed under `unread_cells` on `/api/v1/status`, so an empty member list is never mistaken for a cell without members.

**Cells in cells.** A cell's members can be cells: an owner whose address is another cell's account, or a slug the file lists under `members.cells` when the membership is not on chain. A cell can be a member of any number of cells. Only direct members are listed, so a loop does no harm.

**A cell's own repository.** A cell file in the DAO's governance repository can name the cell's own governance repository (`repo`). `ingestCellRepositories()` (`src/cells/repositories.ts`) then loads that repository's `main` the same way, as the second step of `refresh()`:

- its documents: `index.md` and every Markdown file in its folders, except `cells/`, `readme.md` notes and hidden folders, kept apart from the DAO's in `cell_documents` and replaced as one set. They need front matter with a `title`, like the DAO's;
- its own cell files, `cells/<slug>.md`, for the cells it is made of. They can't name a repository, so only the DAO's repository decides what the server reads, and they can't use a slug or account that another repository's cell has.

The repository's webhook goes to the same address with a secret of its own, `CELL_WEBHOOK_SECRET`. A delivery signed with it can only make the server load `main` of a repository a cell file already names. When the documents change, or any cell or its members do, the cell's site is asked to rebuild. The governance site is asked too when a cell or its members change, because its Cells page is cached until its next build. A cell's site is called through its deploy hook in `CELL_DEPLOY_HOOKS` (a JSON object of cell slug to URL). Both are optional secrets: without them the cron still loads the repository, and no cell's site is called.

**Checking a file before it is merged.** `npm run check-cell` (`scripts/check-cell.mjs`, `src/cells/check.ts`) runs the server's own schema, conflict rules and Safe reader over cell files, compares them with the live cells, and prints one JSON result. The agent skill `cell-setup` (`.agents/skills/`) uses it to turn an "Add a cell" issue into a file and a pull request. Both run only when someone runs them.

**Other member sources** (Splits, Hats, badges) are added as readers beside `src/cells/safe.ts`, each with its value of `members.source`, when a cell needs one.

### First load

New tables are empty until something fills them, and the scheduled check is a poor way to do it: it runs up to 12 hours later, and a source that doesn't answer waits another 12. So a release that adds tables or sources has a step of its own, the Workflow `governance-first-load` (`src/first-load.ts`), started by hand once the migrations are applied and the code that loads the data is deployed.

- **It runs the server's own load:** `sync()`, then the documents, the cells' repositories and the cells' accounts, as on the cron.
- **It retries by itself:** a run in which any source could not be read is tried again, up to 5 times over about 5 minutes. Each try keeps what it read. If something is still missing, the Workflow ends with an error that names it, and it can be started again.
- **It reads the chain's whole history when it has to.** From an empty database that takes about 1,000 requests, because Pocket's smallest range limit is 1,000 blocks, and Pocket allows 60 a minute (measured 2026-12-25). So the first load waits when a provider limits requests, where the cron moves on to the next provider, and it runs `sync()` again for as long as the cursor moves. On a database that is up to date it asks for no more than the cron does.
- **It looks up every ENS name that is due**, not 20 a run, so every member has a name from the start.
- **The sites come last:** once everything is loaded it waits a minute, so that the API's cached answers (`max-age=60`) are gone, then asks the sites that are due to rebuild.
- **It ends with the row counts** of what is stored and any cell file that was refused.

Only someone signed in to the Cloudflare account can start it: with Wrangler, in the dashboard or through Cloudflare's API. Running it again when the tables are full changes nothing and asks for no rebuild. The README has the release steps.

A push that arrives before a migration is applied fails, because its tables don't exist, and GitHub doesn't send it again. The first load reads `main` of every repository, so it picks up what that push would have loaded.

### Snapshot

The retired space (16 proposals, 101 votes) is static data and is served as such. A local script, `scripts/export-snapshot.ts`, is run once against Snapshot's API; its output, `data/snapshot.json`, is committed and bundled with the Worker and never edited by hand. Nothing is stored in D1.

- The API appends these records to the proposals and activity documents and serves them on the proposal detail route.
- Slugs are the proposal's number in creation order with `-L` for legacy: `1-L` … `16-L`.
- The detail route serves each proposal's text as `markdown`, exactly as signed, for the site to render. Snapshot records only the wallet that submitted a proposal; two proposals (14-L and 15-L) name their authors in an "Authors:" line of the text, and those names are served as `authors`. They are the one hand-entered data, in `data/snapshot-authors.json`, keyed by Snapshot proposal id.
- `status` is Snapshot's final `state`; each record links to its Snapshot page and is labelled "Legacy (Snapshot)" on the site.
- Each proposal and each vote on Snapshot is a message signed by the author's or voter's wallet, which Snapshot pins to IPFS. The export keeps each one's CID: a proposal's `contentURI` is `ipfs://<CID>` and each vote carries `ipfs`, so anyone can fetch the signed message and check the signature. Voting power was read from token balances at the proposal's snapshot block (an Ethereum block), served as `snapshotBlock`. Signing costs no gas, so there is no transaction or log index to point to.

---

## 5. Data (D1 `governance-db`)

| Table | Contents |
|---|---|
| `sync_state` | one row: `cursor_block`, `last_run_at`, `last_error`, `rebuild_version`; for the documents `documents_commit`, `documents_hash`, `documents_checked_at`, `documents_error`, `site_build_pending` |
| `dao` | one row: `name`, `description`, `metadata_cid`, `dao_uri` (the on-chain value, from `NewURI`) |
| `events` | `block`, `time`, `log_index`, `tx`, `address`, `name`, `args` (JSON), raw `topics` and `data`. PK `(block, log_index)`. |
| `plugins` | `address`, `kind`, `build`, `slug`, `name`, `settings` (JSON), `metadata_cid`, `supported`, `installed_block`, `uninstalled_block`, `helpers` (JSON) |
| `proposals` | `plugin`, `proposal_id`, `slug`, `status` (`OPEN`, or the outcome once archived), `proposal_type`, `proposal_type_source` (declared / derived), `title`, `summary`, `description` (sanitized HTML), `proposer`, `actions` (JSON), `tally` (JSON, archived only), `start_date`, `end_date`, `created_tx`, `created_log_index`, `executed_tx`, `metadata_cid` |
| `activities` | `kind` (created / vote / approval / executed), `plugin`, `proposal_id`, `member`, `option`, `weight`, `current` (the voter's latest vote), `block`, `time`, `tx`, `log_index`; written when the proposal is archived |
| `members` | `plugin`, `address`, `role`, `weight`, `balance`, `delegate`, `since_tx`, `since_log_index` (the event that made them a member) |
| `permissions` | `where_addr`, `who_addr`, `permission_id`, `condition_addr` (null when none), `condition_state` (JSON), `granted_tx`, `granted_log_index` |
| `metadata` | `cid`, `json` (null when undecodable), `fetched_at` (verified IPFS content) |
| `names` | `address`, `ens`, `safe_owners` (0 when the address is not a Safe, null before the first check), `safe_threshold`, `resolved_at` |
| `cells` | `slug`, `repo` (the repository the file is in), `account`, `frontmatter` (JSON), `body` (Markdown); one row per cell file |
| `cell_repositories` | `repo`, `file_errors` (JSON: the cell files that were not accepted); for a cell's own repository also `cell`, `commit_sha`, `documents_hash`, `checked_at`, `error`, `site_build_pending` |
| `cell_documents` | `repo`, then the columns of `documents`; replaced as one set per repository |
| `cell_accounts` | `account`, `is_safe`, `threshold`, `block`, `read_at`, `dao_uri` (the ENS text record), `document` (JSON: a self-hosted cell's name and description), `error`; one row per cell account |
| `cell_members` | `account`, `address` (a Safe's owners) |
| `documents` | `path` (in the governance repository), `title`, `description`, `frontmatter` (JSON), `body` (Markdown); replaced as one set (§4 Documents) |

`dao`, `plugins`, `members`, `permissions` and the open rows of `proposals` are rebuilt from `events` and `metadata`, replaced in one `batch()`. Archived `proposals` rows and `activities` are written once and never rebuilt. Apart from `documents` and the cell files, D1 holds on-chain data only; legacy Snapshot records come from the bundled file.

---

## 6. API (`/api/v1`, read-only, DAOIP-2)

The public surface is the DAOIP-2 document set. The newer of the two texts is followed: `metagov/daostar` `DAOIPs/daoip-2.md` (last changed 2025-07-15), which is ERC-4824 plus off-chain ids.

| Route | DAOIP-2 role | Returns |
|---|---|---|
| `GET /api/v1/dao` | **daoURI** | `type: "DAO"`, `name`, `description`, and absolute `membersURI`, `proposalsURI`, `activityLogURI`, `governanceURI`, `contractsURI`, `bodiesURI`, `statusURI`, `documentsURI`, `cellsURI` |
| `GET /api/v1/members` | membersURI | `type: "DAO"`, `name`, `members: [{ id }]`, one entry per address |
| `GET /api/v1/proposals` | proposalsURI | `proposals: [{ type: "proposal", id, name, contentURI, status, "proposal-type", calls }]`, Aragon and Snapshot |
| `GET /api/v1/activity` | activityLogURI | `activities: [{ id, type: "activity", proposal: { type, id }, member: { id } }]`, for archived and Snapshot proposals |
| `GET /api/v1/contracts` | contractsURI | `contracts: [{ id, name, description }]` |
| `GET /api/v1/governance.md` | governanceURI | Markdown (`text/markdown`) |
| `GET /api/v1/bodies` | extension (`bodiesURI`) | `bodies: [...]`: each governance body with its settings and permissions |
| `GET /api/v1/status` | extension (`statusURI`) | `status: {...}`: `last_run_at`, `last_error`, untyped proposals, invalid type declarations, unsupported plugins, daoURI registration, the repositories cell files are read from, the cells whose account has never been read |
| `GET /api/v1/documents` | extension (`documentsURI`) | `documents: [{ path, title, description, frontmatter, body }]` with the `repository` and the loaded `commit` (§4 Documents) |
| `GET /api/v1/proposals/{slug}` | extension | one proposal object with its full description, decoded actions and, once archived, its activities |
| `GET /api/v1/cells` | extension (`cellsURI`) | `cells: [...]`: every cell with its account, state, members and what it is a member of (§4 Cells) |
| `GET /api/v1/cells/schema.json` | extension | the cell file's front matter as JSON Schema, from `src/cells/schema.ts` |
| `GET /api/v1/cells/{slug}` | the cell's own **daoURI** | `type: "Entity"`, `name`, `description`, `membersURI`, `memberOfURI`, `documentsURI` |
| `GET /api/v1/cells/{slug}/members` | the cell's membersURI | `type: "Entity"`, `name`, `members: [{ id }]` |
| `GET /api/v1/cells/{slug}/member-of` | extension (`memberOfURI`) | `memberOf: [...]`: the DAO and the cells it is a member of |
| `GET /api/v1/cells/{slug}/documents` | extension (`documentsURI`) | the documents of the cell's own repository, in the shape of `/api/v1/documents` |
| `GET /api/v1/openapi.json` | extension | the OpenAPI document |

### Compliance rules

- **Context and types** are the spec's literal strings: `"@context": "http://www.daostar.org/schemas"` on the daoURI document and `"https://www.daostar.org/schemas"` on the others; `type` values `DAO`, `proposal`, `activity`, `CallDataEVM`, and `Entity` for a cell, since DAOIP-2 asks for another value than `DAO` when the entity is not one. The context URL does not resolve, so nothing may depend on JSON-LD expansion.
- **Ids:**
  - member and contract: CAIP-10, `eip155:1:0x…` checksummed;
  - call `from` and `to`: a plain `0x…` address, which is what the spec's `<EthereumAddress>` means there;
  - Aragon proposal: `eip155:1:<plugin address>?proposalId=<on-chain id, decimal>`;
  - Snapshot proposal: `https://snapshot.org/#/superbenefit.eth?proposalId=<snapshot id>`, the spec's off-chain form with a URL in place of the address (its `daoip-2:<DAO Name>:proposal:<id>` form is only for bare ids);
  - activity: `eip155:1:<tx hash>:<log index>` on chain, `https://snapshot.org/#/superbenefit.eth?voteId=<snapshot id>` off chain (the spec defines no format).
- **Complete documents.** DAOIP-2 has no paging, so every list route returns the whole list with no required parameters. The data is small (57 members, a few dozen proposals); the proposal list carries summaries, not descriptions.
- **Empty fields are omitted,** never `null` or `""` (for example `discussionURI`, which we do not have).
- **Proposal fields:** `name` is the title; `contentURI` is `ipfs://<metadata CID>` (for legacy ones, `ipfs://<CID>` of the signed Snapshot proposal); `status` is `OPEN` or the archived outcome from §4 verbatim (the spec leaves it free text), or Snapshot's `state`; `calls` are `{ type: "CallDataEVM", operation: "call", from: <DAO>, to, value, data }` with raw calldata.
- **Proposal type:** DAOIP-4's `"proposal-type"` field, spelled and valued exactly as DAOIP-4 has it, resolved as in §4 and omitted when unknown.
- **Contracts listed:** the DAO, every installed plugin, their helpers (the token) and condition contracts. Not the PluginSetupProcessor, which is Aragon's.
- **Governance document:** DAOIP-2's `governanceURI` is a Markdown file "for communicating what membership means and how proposals work". It starts with the governance repository's `GOVERNANCE.md`, written for that purpose, then adds a section generated from the same data as the bodies document: each body, its settings, its members count and its permissions in plain language. Until a `GOVERNANCE.md` is loaded, the generated part stands alone under its own title and ends with links to the agreements and policies on the site (`SITE_URL`). It is the standard's human-readable counterpart to R1. Responses carry `Cache-Tag: documents`.
- **Extensions** follow the spec's own rules, which invite them ("the choice of JSON-LD allows for easier extension"; "we encourage extensions of the Membership JSON-LD Schema"):
  - they are extra fields on the standard objects, never changes to a standard field;
  - a field ending in `URI` on the daoURI document must dereference to a JSON-LD object holding the same key without the suffix. `bodiesURI`, `statusURI`, `documentsURI`, `cellsURI` and a cell's `memberOfURI` do exactly that. The one other field of ours that ends in `URI` is `daoURI`, the standard's own name for a cell's document;
  - no extension uses a name the DAOIPs define: `members`, `proposals`, `activityLog`, `governance`, `contracts` on the daoURI document (those would mean an embedded standard document), `attestationIssuersURI`, `grantPoolsURI`, `legalURI`, `taxURI`.
- **Extension fields:**
  - daoURI: `homepage` (the site);
  - member: `address`, `ensName`, `safe: { owners, threshold }` when the address is a Safe, `memberships: [{ body, role, weight, balance, delegate, evidence }]`, and `cell: { slug, name, daoURI }` when the address is a cell's account;
  - body (in the bodies document): `settings`, `permissions`, each permission with its `evidence` (the grant's tx and log index);
  - cell: `slug` (a cell without a file goes by its account's lowercase address), `state` (`detected`: a signer of Operational Governance with no file; `set-up`: it has a file; `linked`: the `daoURI` record of its account's ENS name points at its document here; `self-hosted`: it hosts its own document), `source`, `threshold`, `file` (its cell file on GitHub), `repository`, `readAt`, `block`, `error`, and a member's `source` and `cell`;
  - proposal: `slug`, `body`, `source`, `proposalTypeSource`, `summary`, `proposer`, `startDate`, `endDate`, `evidence` (tx and log index for creation, and for execution once archived), `links` (Aragon app or Snapshot), `snapshotBlock` (legacy only), and once archived `tally`; on the detail route also `description` (on-chain proposals only), `actions` (decoded with the vendored ABIs; raw when unknown), once archived `activities`, and for a legacy proposal `markdown` and `authors`;
  - activity: `kind`, `option`, `weight`, `current`, `block`, `time`, `tx`, `logIndex`, and for a legacy vote `ipfs`.
- **Compliance schemas.** There is no official validator, so the repo holds Zod schemas of the standard fields written from the spec, separate from the route schemas. The test suite that ran every list route's output through them was removed with the agent-added CI (PR #36), and the checking code only that suite used was removed after it; the schemas stay as the written record of the standard's fields. Automated checks wait until CI/CD is designed.

### Other DAOIPs

All were read against this design (`metagov/daostar` `DAOIPs/`, DAOIP-1 to DAOIP-10; DAOIP-2 is in Review, the rest are Draft, which is why only DAOIP-2 and DAOIP-4 are relied on).

| DAOIP | What it adds | Here |
|---|---|---|
| 3 Attestations | `attestationIssuersURI`, required only of DAOs that claim DAOIP-3 | Not claimed; field absent. |
| 4 Proposal types | `proposal-type` on proposals (`treasury/grant`, `metagov/small-change`, …) | **Used:** the Proposal Policy adopts these categories. Only DAOIP-4's own values are emitted. |
| 5 Grants | `grantPoolsURI` | Not applicable. |
| 6 daoURI via ENS | a `daoURI` text record | Not available for the DAO (see Registration). Read for cells, whose ENS name can point at their document here. |
| 7 EAS schema registry | schemas for DAOIP-3 attestations | Not applicable. |
| 8 Security controls | recommended governance controls, not an API | Not applicable to the server. |
| 9 Legal, 10 Tax | `legalURI`, `taxURI` | Not published. |

### Registration

The DAO contract implements `IERC4824`, and its `daoURI()` is currently empty. An admin sets it by calling `setDaoURI("https://governance.superbenefit.org/api/v1/dao")`. The sync decodes the DAO's `NewURI` event, and `/api/v1/status` reports whether the on-chain value points at this server. Once it is set, anyone can call `logRegistration(dao)` on DAOstar's ERC-4824 index (`0x4f2c…00fa`) to announce it; that is one optional transaction. ENS registration (DAOIP-6) is not available: `sb.dao.eth` records are controlled by Aragon's registrar.

### Serving

- Content type `application/json` (`text/markdown` for the governance document).
- Descriptions are returned as stored: already sanitized HTML.
- `Cache-Control: public, max-age=60, stale-if-error=86400` (no `s-maxage` or `must-revalidate`, which would switch the stale behaviour off). Workers Cache also covers the site's calls through the service binding. The short `max-age` keeps it from adding to the site's page cache; `stale-if-error` is what keeps the site working when the server or D1 is down. A 5xx response is sent with `Cache-Control: no-store`, so an error never replaces the last good copy.
- An `ETag` on every 200, from Hono's `etag()` middleware (a hash of the body). A request whose `If-None-Match` holds it gets a 304 with no body.

**Cheap requests:** each handler is one or two D1 queries. The slug parameter is validated; responses are not re-validated at request time (they were validated when written). `openapi.json` is generated by `npm run openapi`, committed, and served as a static module; regenerate it whenever a route changes.

**Cells:** responses under `/api/v1/cells` carry `Cache-Tag: cells`, purged when a cell, its members or its documents change, before any site is asked to rebuild.

**Documents:** `/api/v1/documents` and `/api/v1/governance.md` responses carry `Cache-Tag: documents`, which a load that changes the set purges before it asks the site to rebuild.

**Security:** the API is `GET`/`HEAD` only; the only parameters are a proposal's and a cell's slug, pattern-matched; a request with a query string gets a 400, since no route takes one and each distinct query string would otherwise miss the cache and read D1; handlers read D1 only, so a request can never cause an upstream call; CORS `*` without credentials, from Hono's `cors()`, whose preflight answer allows GET and HEAD only; the standard security headers from Hono's `secureHeaders()`, with `Cross-Origin-Resource-Policy: cross-origin` since other sites may read the API; one JSON error shape with no upstream details. The one other route is the webhook, `POST /api/v1/hooks/github`, handled before the API: it acts only on a delivery signed with `GITHUB_WEBHOOK_SECRET` from `GOVERNANCE_REPO`, or with `CELL_WEBHOOK_SECRET` from a cell's own repository, and makes its upstream calls after the response.

**Code layout:** `src/index.ts` (fetch + scheduled), `src/first-load.ts` (the Workflow), `src/api/` (one module per DAOIP-2 resource: `dao`, `members`, `proposals`, `activity`, `contracts`, `governance`, plus `bodies`, `cells`, `documents` and `status`; `app.ts` registers them; `daoip2.ts` holds the standard's schemas), `src/sync/` (`rpc`, `logs`, `discovery`, `apply`, `archive`, `ipfs`, `ens`, `sync`), `src/documents/` (`archive`, `ingest`, `builds`, `webhook`), `src/cells/` (`schema`, `files`, `safe`, `repositories`, `sync`, `refresh`, and `check` for the script), `src/db/`, `data/snapshot.json`, `abi/`, `migrations/`, `scripts/export-snapshot.ts`, `scripts/check-cell.mjs`. Dependencies: `hono`, `@hono/zod-openapi`, `zod`, `viem`, `multiformats`, `@ipld/dag-pb`, `ipfs-unixfs`, `sanitize-html`, `nanotar` (the source archive) and `yaml` (front matter).

---

## 7. Site (`governance-site`)

The site as built is described in `superbenefit/governance-site/.docs/ARCHITECTURE.md`. This section keeps the decisions.

- **Plain Astro 7 + `@astrojs/cloudflare`.** The site was first rebuilt on Starlight; the relaunch design (body pages, proposal cards, a section menu on mobile) did not fit Starlight's fixed docs layout, so the site now has its own layouts and components, following the relaunch mockup kit. It keeps the domain.
- **Rendering mode:** Astro's default (static) output with the Cloudflare adapter. Agreements, policies, templates, the code of conduct and the contributing guide are prerendered. Governance routes set `export const prerender = false` and render on request. The adapter is configured with `session: false`, so it does not provision a KV namespace.
- **Documents:** the `docs` collection uses a build-time content loader in `src/loaders/governance.ts` that reads `/api/v1/documents` once per build. Each entry keeps its repository path, so page URLs follow the repository's folders, and its Markdown is rendered with the site's processor, which rewrites links between documents to site pages. A build fails when the server is unreachable or serves no documents, so a bad build never replaces the live site. The server's deploy hook starts the build when the documents change (§4 Documents). The site has no submodule and reads no repository.
- **Live collections** (`src/live.config.ts`): `bodies`, `proposals`, `members` and `activities`, mirroring the server's documents and all backed by one live loader, `src/loaders/governance.ts`.
  - The loader is the only code that knows the server. It calls the `GOVERNANCE` service binding (`import { env } from 'cloudflare:workers'`), or `GOVERNANCE_URL` in local dev.
  - `loadCollection` fetches the whole document and filters it in the loader (`getLiveCollection('proposals', { body: 'gcp', status: 'OPEN', type: 'treasury/grant' })`); the documents are small and cached. `loadEntry` fetches `/api/v1/proposals/{slug}` for a proposal and picks from the document for a body or member.
  - Types come from `/api/v1/openapi.json` (`npm run api:types`) through the `LiveLoader<…>` generics, so there is no second schema in the site.
  - Loader errors (server down, entry not found) come back as `error` from `getLiveEntry` / `getLiveCollection`; pages render a 404 or a "data unavailable" state.
- **Caching:** Astro route caching with the Cloudflare provider (`cache: { provider: cacheCloudflare() }`, which turns on Workers Cache for the site).
  - `routeRules` give every governance route `{ maxAge: 43200 }` (12 hours; the data changes no more often).
  - An archived or legacy proposal page never changes, so it sets `Astro.cache.set({ maxAge: 2592000 })` (30 days).
  - Error and "data unavailable" responses are not cached.
  - The Cloudflare provider is still marked experimental, so Astro and the adapter are pinned to exact versions. If it changes, the fallback is the same thing done by hand: a `Cache-Control` header and `"cache": { "enabled": true }` in `wrangler.jsonc`.
- **Pages:** the overview `/`; one page per governing body, `/community/`, `/dao/` and `/administration/` (General Circle); `/metagovernance/` (amendments, each body's on-chain setup and permissions, the API); `/proposals/` and `/proposals/[slug]`; `/members/` (the bodies) with `/members/directory/` and `/members/directory/[address]`; `/policies/`; `/search/`. Old URLs (`/governance/...`, `/members/[address]`, Snapshot proposal ids) redirect to their new pages.
- **Proposal list:** open and archived proposals together, filterable by body, status (open or outcome) and proposal type.
- **Proposal page, open:** title, summary, proposal type, start and end dates, proposer, the body that decides, who can vote (that body's members), evidence links for its creation, and "Open in Aragon" to view or vote there. Once its end date has passed it reads "Voting ended, final record pending" and the link is "Open in Aragon" to view only. This uses only the row's `end_date`; there is no live check.
- **Proposal page, archived:** title, summary, outcome, proposal type, start and end dates, proposer, the body that decided, final tally, votes or approvals, decoded actions, the description (server-sanitized, rendered as is), evidence links (Etherscan and Blockscout for each tx and log), and "Open in Aragon".
- **Proposal page, legacy:** the Snapshot record as served: links to the signed proposal and each signed vote on IPFS, the block voting power was read at, and its link to Snapshot.
- **Body page:** settings, members, and permissions in plain language, including "anyone can…" grants and what each condition allows, each with its evidence links.
- **Member page:** memberships with evidence links, and the member's votes from the `activities` collection.
- Pages render fully without JavaScript (R8).
- **License:** MIT.

---

## 8. Failure behaviour

| Failure | Effect |
|---|---|
| One RPC down | The next provider in `RPC_URLS` that can serve the request takes its place. |
| A run fails (every provider fails, or a crash) | Events and cursor move together, so nothing half-applied remains; the next run resumes from the cursor. `last_error` is shown on `/api/v1/status`. |
| IPFS down | "Metadata pending", retried each run; a finished proposal is archived once its own and its plugin's metadata are stored, and shows "Voting ended, final record pending" until then. |
| Server or D1 down | The site's cached pages keep serving; on a page miss, the server's Workers Cache returns its last API responses for up to a day (`stale-if-error`), across deploys. A route never requested before has nothing to fall back on and shows "data unavailable". Agreements and policies are prerendered; a site build that cannot read them fails and leaves the live site as it was. |
| Unknown plugin or build | Listed on `/api/v1/status`; supported by adding its ABI and redeploying. |
| Webhook delivery missed, or GitHub down | The documents stay as they are; the next cron tick loads `main`. The error is shown on `/api/v1/status`. |
| A push arrives before the migration its code needs | Nothing is loaded, and the error is shown on `/api/v1/status`. The first load, run after the migration, loads it. |
| A source is down during the first load | What could be read is stored, and the Workflow tries again. After its last try it ends with an error that names what is missing, and the sites are not asked to rebuild by it. |
| Deploy hook fails | The documents are stored; the request stays pending and the next load (push or cron) asks again. |
| A cell file is not valid | That cell keeps its last good version, or is not listed as set up if it has none. Other cells and the documents are not affected. |
| A cell's own repository can't be loaded, or one of its documents is not valid | That repository's last good set stays, with the error on `/api/v1/status`. Nothing else is affected. |
| A cell's account can't be read | That cell keeps the members last read, with the error beside them. If it has never been read, `/api/v1/cells` and `/api/v1/status` say so, with the reason. |

Failures are diagnosed from Workers Logs; each run logs one structured summary line.

---

## 9. Build order

**Server**

1. Bring the existing server to this plan. The schema drops the `proposal_reads` table and the `cursor_hash`, `synced_at`, `lease_until`, `checks_pending`, `executable` and `read_block` columns; adds `last_run_at`, `proposals.proposer` and `proposals.created_log_index`; replaces `activities.proposal_slug` with `plugin` and `proposal_id`; and allows a null `metadata.json`. `governance-db` was never migrated, so these changes are part of the one initial migration, `0001_initial.sql`. Delete `src/sync/multicall.ts` and `src/sync/checks.ts`, remove `asOf` from every handler and from `openapi.json`, and set the cron to `0 */12 * * *` (§2 settings).
2. RPC layer: provider list with capabilities and fallback, finalized pin, adaptive chunked `getLogs`.
3. Trimmed ABIs and event decoding (§4 event table).
4. Discovery: the watch list from PluginSetupProcessor and `Granted` events, plugin identification, unsupported builds.
5. Rebuilding plugins, settings, members and permissions (with condition state) from events.
6. Open proposals from events, numbering, and action decoding; archiving with outcomes, final tallies and activities (§4 Archiving).
7. IPFS metadata with raw-block verification and description sanitizing; proposal types (declared, then derived); ENS names.
8. `sync()` and the cron: cursor, atomic per-chunk writes, rebuild-on-change, the archive step, `sync_state`, the log line.
9. The DAOIP-2 API: the six standard documents, the three extension routes, the standard's schemas, the committed OpenAPI document and caching headers.
10. Snapshot export script, the committed `data/snapshot.json`, and serving it in the proposals, activity and detail routes with `-L` slugs.
11. Deploy on the server's domain, backfill, and a one-time comparison of every proposal, member list and permission against the Aragon app. Then an admin sets the daoURI.

**Site**

12. Bring the existing site to this plan: remove the `status` live collection and `DataAge`; set `routeRules` to `{ maxAge: 43200 }` with no `swr`; regenerate the API types (`npm run api:types`). Check with `npm run check` and `npm run build`.
13. The governance live loader and live collections, generated types, the service binding and route caching.
14. Governance and body pages.
15. Proposal list and proposal pages (open, archived, legacy).
16. Member list and member page.
17. Cut-over on the existing domain. The old site's proposal URLs redirect to their `-L` pages through a static redirect map committed with the site.

---

## 10. Decisions

| Decision | Value |
|---|---|
| Platform | Cloudflare Workers (Paid) + D1; 2 Workers, 1 database, 1 Cron Trigger; no Workflows, Queues, Durable Objects, KV or R2 |
| Data source | Ethereum via keyless public RPCs; no Aragon API, no Cloudflare Web3 gateway, no light client, no block explorer API |
| Sync | one cron, every 12 hours (`0 */12 * * *`), reading at the finalized block; one provider per request, falling back down `RPC_URLS`; rebuild only when events or metadata arrive |
| Live data | none; nothing is kept current between runs |
| Open proposals | basic information, who can vote, and a link to the Aragon app; no tally or votes |
| Archive | a proposal that is executed or past its end date is finished; once its and its plugin's metadata are stored, its final record and slug are written once and never recomputed; TokenVoting `ACCEPTED` is final |
| Discovery | PluginSetupProcessor events and `Granted` conditions; watch from the prepare block |
| Verification | IPFS content hash and evidence links; no proofs |
| Voting power | delegated votes, from `DelegateVotesChanged` |
| Sanitizing | on the server, when a proposal row is built; raw verified metadata is kept |
| API | DAOIP-2 (`daoip-2.md`, 2025-07-15): daoURI plus members, proposals, activity log, contracts and governance documents; complete lists; our data as extension fields |
| Proposal types | DAOIP-4 `proposal-type`: declared in the description, else derived from actions, else omitted and reported |
| Registration | on-chain `daoURI()` set by an admin; no ENS record |
| Server ↔ site | the same API over a service binding (`fetch`), read by Astro live collections through one loader; documents read over HTTPS at build time |
| Documents | loaded by the server from the governance repository on each push to `main` (webhook, cron fallback), served at `/api/v1/documents`; the site rebuilds through its deploy hook |
| Cells | the signers of Operational Governance plus the cell files in the governance repository; members read from each cell's Safe |
| Caching | Workers Cache on both Workers; the server's shared across versions; site pages up to 12 hours, archived and legacy proposal pages 30 days |
| Site rendering | plain Astro, static output; governance routes on demand, cached with Astro route caching (`cacheCloudflare`) |
| Snapshot | static: exported once to a committed JSON file and served from the bundle; slugs `1-L` … `16-L` |
| Proposal templates | in the governance repository, one per DAOIP-4 category, each carrying its type line |
| Site license | MIT |
