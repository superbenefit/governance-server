# SuperBenefit Governance: System Plan

Status: **agreed**, revised 2026-12-07 after a source-level and live-probe review, and restructured as a DAOIP-2 "DAO API". This is the single plan for the governance server and the site that consumes it.

Research behind it is in `superbenefit/governance-site/.docs/research/` (`aragon-tooling.md`, `sb-dao-onchain.md`, `rpc-providers.md`, `chain-queries.md`). Where this plan and the research differ, this plan is newer and wins. Real Aragon API responses for our DAO are in `test/fixtures/aragon/`, used only as test fixtures.

---

## 1. Goal

A public site that shows SuperBenefit's governance: its **structure**, **members** and **proposals**, next to the existing agreements and policies.

The server owns the data and the site only renders it. The site reads the server through Astro **live collections**: one loader module is the only site code that knows the server, so the server's internals can change without touching the pages.

### Requirements

| | Requirement |
|---|---|
| R1 | **Structure:** governance bodies (Admin, the two multisigs, token voting), their settings and who can do what. "Who can do what" includes grants to anyone (`ANY_ADDR`) and the current state of permission conditions. |
| R2 | **Members** of each body (admins, signers, token holders), with ENS names. A token holder's **voting power** is their delegated votes, shown next to their balance and delegate. |
| R3 | **Proposals** from Aragon (with status, votes and actions) and from the retired Snapshot space, each with its **proposal type** (the DAOIP-4 categories the Proposal Policy adopts). |
| R4 | **Evidence:** every on-chain record links to its transaction and log on Etherscan and Blockscout. |
| R5 | **Act:** each Aragon proposal links to its page in the Aragon app, where voting happens for now. |
| R6 | **Data age** is shown on every page, with a warning when sync has stalled or failed a check. |
| R7 | Agreements and policies, from the site's git submodule (as today). |
| R8 | **Public API:** the same data as a read-only, **DAOIP-2 compliant** API (DAOstar's "DAO API"), for the site and for any other DAO tool. |
| R9 | Pages render fully **without JavaScript**. |

**Freshness:** everything within about 30 min (15 min sync interval + finality lag). Settled proposals never change.

**Cost:** Workers Paid plan. No other paid service, no API keys.

**Out of scope for v1:** interactive voting/proposing, Hats roles, MCP, DAOIP-3 attestations, cryptographic proofs and in-browser validation.

---

## 2. Architecture

```
 Ethereum (keyless public RPCs) · IPFS gateways · ENS
        │  cron every 15 min: sync()
        ▼
 governance-server   Worker: Hono + D1 · read-only JSON API /v1
        │  service binding (fetch); Workers Cache, max-age 60 s + stale-if-error
        ▼
 governance-site     Worker: Astro 7 + Starlight
                     live collections → governance pages rendered on request,
                     cached by Astro route caching (Workers Cache, 5 min)
                     agreements/policies prerendered from the submodule
```

Two Workers, one D1 database, one Cron Trigger. No KV, R2, Queues, Durable Objects or Workflows. No secrets.

The **API is the contract** between the two. The site never reads D1 or the chain.

**The server is a DAO API.** It is structured the way DAOIP-2 / ERC-4824 describes a DAO: one entry document, the **daoURI**, that links to five resources: **members**, **proposals**, **activity log**, **contracts** and **governance**. The derived tables (§5), the API routes (§6) and the site's collections (§7) all follow those five resources. Everything SuperBenefit needs beyond the standard (bodies, voting power, statuses, evidence) is carried as extra fields on the standard documents, which DAOIP-2 allows.

**Why a plain cron and not Workflows:** a normal run is about five outbound calls and the full backfill is under 60. The per-chunk cursor in D1 makes a run resumable and the next tick is the retry, so durable steps would add a primitive without removing any code.

**Wrangler settings (server):** D1 binding, cron `*/15 * * * *`, `"cache": { "enabled": true, "cross_version_cache": true }` (Wrangler ≥ 4.107; without `cross_version_cache` every deploy empties the cache and with it the stale copies §8 relies on), `nodejs_compat`, `"observability": { "enabled": true }`, and plain `vars`: `RPC_URLS`, `IPFS_GATEWAYS`, `PUBLIC_URL` (the server's own origin, for the absolute URIs in the daoURI document) and `SITE_URL`. The service binding must use `fetch`, not RPC methods: Workers Cache only covers `fetch`.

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
- Proposal ids are hashes, not counters. Numbering by creation order per plugin reproduces the Aragon app's slugs.
- Volume: 257 logs in 11 blocks from creation to block 26,580,818; 57 token holders.

ABIs are vendored from `aragon/artifacts-hub` at commit `8973f71` (Admin 1.2, Multisig 1.3, TokenVoting 1.5, DAO 1.4, GovernanceERC20, PluginSetupProcessor, ExecuteSelectorCondition), **trimmed to the events and functions this plan names**.

---

## 4. Sync (server)

One function, `sync()`, run by the cron. It is built so that an idle run (no new logs, no open proposals) costs three RPC calls (the pin, and one empty log range from each of two providers, each range a single `eth_getLogs` over all watched addresses and topics) and writes one row, `sync_state`, twice: once to take the lease and once to record the run.

1. **Lease.** Take a 10-minute lease in `sync_state`; if another run holds it, exit.
2. **Pin** the `finalized` block `F` (number, hash, timestamp). Every read in the run is at `F`, so there is nothing to handle for reorgs. If `F` has not advanced, exit.
3. **Logs:** `eth_getLogs` from `cursor + 1` to `F`, filtered by address and by `topic0`:
   - the **watch list** (the DAO, installed plugins, their helper contracts such as the token, and condition contracts) for the events in the table below;
   - the **PluginSetupProcessor** for events whose indexed `dao` is ours.
   - Ranges start at 5,000 blocks and halve on a range error (Pocket's limit varies from 1,000 to 100,000 by backend).
   - Each chunk is fetched from **two providers** and compared by a SHA-256 over the canonical fields of every log (`blockHash`, `logIndex`, `transactionHash`, `address`, `topics`, `data`). On a mismatch nothing is applied and the run stops.
   - If a chunk adds an address to the watch list (see "Discovery"), the same chunk is fetched again for that address before it is applied.
   - For each block that has logs, the block's timestamp is fetched once (`eth_getBlockByNumber`) and stored with its events; activities take their time from it.
   - Each chunk's decoded events and the new cursor are written in **one D1 `batch()`**, so they can never disagree. A long backfill spreads over several runs.
4. **Metadata:** fetch new IPFS CIDs (proposal, plugin and DAO metadata) once. The raw block is fetched (`?format=raw`), its SHA-256 is checked against the CID's multihash, and the dag-pb/UnixFS block is decoded. Files that are not a single block stay "metadata pending". The verified content is stored as fetched in `metadata`. Proposal descriptions (the Aragon app writes HTML) are **sanitized when the proposal row is built**, against a tag allow-list, so only sanitized HTML ever reaches `proposals` and the API.
5. **Rebuild**, only if this run stored events or new metadata (or the stored `rebuild_version` is older than the code's): recompute plugins, members, permissions, proposals and activities from all stored events. Proposals are created in a first pass and activities attached in a second, so event order within a transaction does not matter.
6. **Read state** at `F` in one Multicall3 batch. Skipped when there is nothing to read. It needs the rebuild's output, so it follows step 5; when the run has no new logs, that is straight after the pin. A run that is still backfilling skips it until the cursor reaches `F`.
   - For every **open** proposal: `getProposal`, `hasSucceeded`, and for an `ACCEPTED` one a simulated `execute(id)`. Each simulation is its own `eth_call`, outside the batch, so one proposal's simulated effects cannot change another's result.
   - Reads are written to `proposal_reads`, which a rebuild does not touch; a settled proposal's last read stays there for good.
   - **Checks**, whenever `checks_pending` is set (a rebuild sets it; passing checks clear it, so a backfill's last rebuild is still checked once the cursor reaches `F`): `isListed(m)` for every derived signer and `addresslistLength()` per multisig; `getVotes(h)` for every derived token member and `totalSupply()`; `hasPermission` for every derived admin. On a mismatch the run is recorded as failed (`last_error`) and R6's warning shows.
7. **Names:** resolve ENS names for new addresses with viem `getEnsName`, with `ccipRead: false` (`.eth` primary names do not need it, and it would let contracts choose URLs the Worker fetches). Refresh after 7 days, at most 20 names per run.
8. **Record** `cursor`, `synced_at`, `last_error` and release the lease.

### Events decoded

| Source | Events | Feeds |
|---|---|---|
| DAO | `Granted`, `Revoked`, `MetadataSet`, `Executed`, `NewURI` | permissions, admin members, DAO identity, execution evidence, the registered daoURI |
| PluginSetupProcessor | `InstallationPrepared`, `InstallationApplied`, `UpdateApplied`, `UninstallationApplied` | plugin list and watch list |
| Any plugin | `ProposalCreated`, `ProposalExecuted`, `MetadataSet`, `TargetSet`, `Upgraded` | proposals, settings |
| Multisig | `Approved`, `MembersAdded`, `MembersRemoved`, `MultisigSettingsUpdated` | activities, members, settings |
| TokenVoting | `VoteCast`, `VotingSettingsUpdated`, `VotingMinApprovalUpdated` | activities, settings |
| Token | `Transfer`, `DelegateChanged`, `DelegateVotesChanged` | balance, delegate, voting power |
| ExecuteSelectorCondition | `SelectorAllowed`, `SelectorDisallowed` and its native-transfer events | condition state |

### Discovery

The watch list is derived from the events themselves, starting from the DAO and the PluginSetupProcessor at the DAO's creation block:

- `InstallationPrepared` names the plugin, its helper contracts and its plugin repo and version. The plugin and helpers join the watch list **from that block**, which is the block their setup events are in.
- A condition contract joins when a `Granted` event names it. Its own events can predate that grant (they are emitted in the plugin's prepare transaction), so its logs are back-filled from the DAO's creation block.
- The plugin repo and version are looked up in the vendored artifacts-hub address book. A known build is decoded; an unknown one is listed on `/v1/status` as unsupported.
- A plugin is **installed** from `InstallationApplied` to `UninstallationApplied`. Uninstalled plugins keep their history and are labelled as such.
- `UpdateApplied` or `Upgraded` to a build we have no ABI for marks the plugin unsupported from that block.

### Derived data

- **Admins:** holders of `EXECUTE_PROPOSAL` on the Admin plugin (`Granted`/`Revoked`).
- **Signers:** `MembersAdded` minus `MembersRemoved`.
- **Token members:** every address with a balance or votes. `weight` is the latest `DelegateVotesChanged.newBalance`; `balance` comes from `Transfer`; `delegate` from `DelegateChanged`.
- **Permissions:** `Granted` minus `Revoked`, keeping the grant transaction. The `ALLOW_FLAG` condition value means "no condition". `ANY_ADDR` is stored as such and presented as "anyone". Each condition contract's current state (allowed selectors) is kept with the permission it guards.
- **Settings:** the latest settings event per plugin.
- **Activities:** one per proposal creation, vote or approval, and execution, each with its transaction and log index. Every vote is kept; the one that counts is the latest per voter.

### Proposal status

Status comes from contract getters at `F`; the rules below are from the verified source of the installed builds. Names follow gov-ui-kit's `ProposalStatus`.

| Plugin | Status | Settled? |
|---|---|---|
| Admin | Always `EXECUTED` (it executes in the same transaction that creates the proposal). No getter is called: `getProposal` does not exist on Admin. | yes |
| Multisig | `executed` → `EXECUTED`. Else `t(F) < startDate` → `PENDING`; `t(F) ≤ endDate` → `EXECUTABLE` if `approvals ≥ minApprovals`, otherwise `ACTIVE`; after `endDate` → `EXPIRED`. | when `EXECUTED` or `EXPIRED` |
| TokenVoting | `executed` → `EXECUTED`. Else `t(F) < startDate` → `PENDING`; `t(F) < endDate` → `ACTIVE`; otherwise `hasSucceeded` → `ACCEPTED` (passed, awaiting execution; execution never expires) or `REJECTED`. | when `EXECUTED` or `REJECTED` |

- Multisig `hasSucceeded` has no time check and is not used for status.
- An `ACCEPTED` proposal whose simulated `execute` reverts is returned with `executable: false` and shown as "passed, cannot be executed" (today: any token-voting proposal with an action other than `setMetadata`).
- Tallies come from `getProposal`; the vote list comes from the `VoteCast` (latest per voter, since vote-replacement mode allows re-voting) and `Approved` activities.
- Open proposals (`PENDING`, `ACTIVE`, `EXECUTABLE`, `ACCEPTED`) are re-read every run. Settled ones are never re-read.
- `canExecute` is never used for status (on Admin it is always `true`).
- Numbering is per plugin, in creation order (`GCP-1`, `SBP-1`, `ADMIN-1`, …), matching the Aragon app's slugs. A plugin's prefix is its metadata's `processKey` when that is 1 to 64 letters and digits; otherwise, and while the metadata is pending, it is the plugin's address. The Aragon app URL is `https://app.aragon.org/dao/ethereum-mainnet/sb.dao.eth/proposals/{SLUG}`.

### Proposal type

SuperBenefit's Proposal Policy adopts the DAOIP-4 categories, so every proposal carries one of DAOIP-4's types: `treasury/grant`, `treasury/budget`, `treasury/investment`, `treasury/other`, `protocol/small-change`, `protocol/major-change`, `protocol/other`, `metagov/small-change`, `metagov/major-change`, `metagov/delegate-governance`, `metagov/spinout`, `metagov/merger`, `metagov/other`.

Nothing on chain records the type, so it is resolved in this order and the source is kept:

1. **Declared** by the proposer: a line `Proposal type: <type>` in the proposal's description (any case, anywhere in the text, read from the verified metadata before sanitizing). The first such line wins. It is visible to voters in the Aragon app. A value outside the list is ignored and reported on `/v1/status`.
2. **Derived** from the decoded actions, by the first rule that matches:

   | Actions include | Type |
   |---|---|
   | plugin install, update or uninstall; `grant`/`revoke` (other than the Admin plugin's `EXECUTE_PROPOSAL`); an upgrade; a condition change (`allowSelectors`, …) | `metagov/major-change` |
   | member or admin changes; multisig or voting settings; `setMetadata`; `setDaoURI` | `metagov/small-change` |
   | token `mint`, an ERC-20 transfer, or a call carrying ETH | `treasury/other` |
   | anything else, or no actions | none |

3. **None:** the field is omitted, and the proposal is listed on `/v1/status` as untyped so it can be given a declaration next time.

Admin proposals have no description and are always derived. Legacy Snapshot proposals follow the same order (a declaration line in their text, otherwise no type) and are never reported as untyped.

**Templates.** The governance repository holds one proposal template per DAOIP-4 category under `proposals/templates/` (treasury, protocol, metagovernance), built on DAOIP-4's template sections. Each starts with a `Proposal type:` line set to the category's commonest type (`treasury/grant`, `protocol/small-change`, `metagov/small-change`) with the category's other types listed beneath it on a line that begins `Other types:`, to swap in, so a proposal written from a template is always typed. The Proposal Policy links to them, and the site renders them with the rest of the submodule.

### Providers

`RPC_URLS` is an ordered list of keyless providers. Measured 2026-12-07:

| Provider | Logs | State |
|---|---|---|
| PublicNode (`ethereum-rpc.publicnode.com`) | last ~10,000 blocks only | ~100 blocks behind head |
| Pocket (`eth.api.pocket.network`) | full history; range limit varies | archive |
| MEV Blocker | full history; 10,000-block ranges | archive |
| BlockPI | full history; 5,000-block ranges | 128 blocks behind head |

- **Pin and state reads:** PublicNode first. `F` is about 66 blocks behind head, close to PublicNode's state window, so a "state unavailable" error falls back to Pocket, then MEV Blocker.
- **Logs:** any two providers that can serve the range. Within the last 10,000 blocks that is PublicNode plus one other; older ranges (backfill, or catch-up after more than about 33 h) use two of Pocket, MEV Blocker and BlockPI.
- Every outbound call has a timeout and a response size cap, and every response is Zod-validated before use. A `null` result is treated as "unavailable", never as "empty".

`IPFS_GATEWAYS` is an ordered list: `ipfs.filebase.io`, then `gateway.pinata.cloud`. (ipfs.io and dweb.link no longer serve server-side requests.) The hash check makes the gateway untrusted.

### Snapshot

The retired space (16 proposals, 101 votes) is static data and is served as such. A local script, `scripts/export-snapshot.ts`, is run once against Snapshot's API; its output, `data/snapshot.json`, is committed and bundled with the Worker. Nothing is entered by hand and nothing is stored in D1.

- The API appends these records to the proposals and activity documents and serves them on the proposal detail route.
- Slugs are the proposal's number in creation order with `-L` for legacy: `1-L` … `16-L`.
- `status` is Snapshot's final `state`; each record links to its Snapshot page and is labelled "Legacy (off-chain)" on the site.

---

## 5. Data (D1 `governance-db`)

| Table | Contents |
|---|---|
| `sync_state` | one row: `cursor_block`, `cursor_hash`, `synced_at`, `last_error`, `lease_until`, `rebuild_version`, `checks_pending` |
| `dao` | one row: `name`, `description`, `metadata_cid`, `dao_uri` (the on-chain value, from `NewURI`) |
| `events` | `block`, `time`, `log_index`, `tx`, `address`, `name`, `args` (JSON), raw `topics` and `data`. PK `(block, log_index)`. |
| `plugins` | `address`, `kind`, `build`, `slug`, `name`, `settings` (JSON), `metadata_cid`, `supported`, `installed_block`, `uninstalled_block`, `helpers` (JSON) |
| `proposal_reads` | `plugin`, `proposal_id`, `status`, `executable`, `tally` (JSON), `read_block`: the latest getter results per proposal; not rebuilt |
| `proposals` | `plugin`, `proposal_id`, `slug`, `status`, `executable`, `proposal_type`, `proposal_type_source` (declared / derived), `title`, `summary`, `description` (sanitized HTML), `actions` (JSON), `tally` (JSON), `start_date`, `end_date`, `created_tx`, `executed_tx`, `metadata_cid`, `read_block` |
| `activities` | `kind` (created / vote / approval / executed), `proposal_slug`, `member`, `option`, `weight`, `current` (the voter's latest vote), `block`, `time`, `tx`, `log_index` |
| `members` | `plugin`, `address`, `role`, `weight`, `balance`, `delegate`, `since_tx`, `since_log_index` (the event that made them a member) |
| `permissions` | `where_addr`, `who_addr`, `permission_id`, `condition_addr` (null when none), `condition_state` (JSON), `granted_tx`, `granted_log_index` |
| `metadata` | `cid`, `json`, `fetched_at` (verified IPFS content) |
| `names` | `address`, `ens`, `resolved_at` |

`dao`, `plugins`, `proposals`, `activities`, `members` and `permissions` are rebuilt from `events`, `metadata` and `proposal_reads`. The rebuild replaces them in one `batch()`. D1 holds on-chain data only; legacy Snapshot records come from the bundled file.

---

## 6. API (`/v1`, read-only, DAOIP-2)

The public surface is the DAOIP-2 document set. The newer of the two texts is followed: `metagov/daostar` `DAOIPs/daoip-2.md` (last changed 2025-07-15), which is ERC-4824 plus off-chain ids.

| Route | DAOIP-2 role | Returns |
|---|---|---|
| `GET /v1/dao` | **daoURI** | `type: "DAO"`, `name`, `description`, and absolute `membersURI`, `proposalsURI`, `activityLogURI`, `governanceURI`, `contractsURI`, `bodiesURI`, `statusURI` |
| `GET /v1/members` | membersURI | `type: "DAO"`, `name`, `members: [{ id }]`, one entry per address |
| `GET /v1/proposals` | proposalsURI | `proposals: [{ type: "proposal", id, name, contentURI, status, "proposal-type", calls }]`, Aragon and Snapshot |
| `GET /v1/activity` | activityLogURI | `activities: [{ id, type: "activity", proposal: { type, id }, member: { id } }]` |
| `GET /v1/contracts` | contractsURI | `contracts: [{ id, name, description }]` |
| `GET /v1/governance.md` | governanceURI | Markdown (`text/markdown`) |
| `GET /v1/bodies` | extension (`bodiesURI`) | `bodies: [...]`: each governance body with its settings and permissions |
| `GET /v1/status` | extension (`statusURI`) | `status: {...}`: cursor block, `synced_at`, `last_error`, unsupported plugins, untyped proposals, daoURI registration |
| `GET /v1/proposals/{slug}` | extension | one proposal object with its full description, decoded actions and activities |
| `GET /v1/openapi.json` | extension | the OpenAPI document |

### Compliance rules

- **Context and types** are the spec's literal strings: `"@context": "http://www.daostar.org/schemas"` on the daoURI document and `"https://www.daostar.org/schemas"` on the others; `type` values `DAO`, `proposal`, `activity`, `CallDataEVM`. The context URL no longer resolves, so nothing may depend on JSON-LD expansion.
- **Ids:**
  - member and contract: CAIP-10, `eip155:1:0x…` checksummed;
  - call `from` and `to`: a plain `0x…` address, which is what the spec's `<EthereumAddress>` means there;
  - Aragon proposal: `eip155:1:<plugin address>?proposalId=<on-chain id, decimal>`;
  - Snapshot proposal: `https://snapshot.org/#/superbenefit.eth?proposalId=<snapshot id>`, the spec's off-chain form with a URL in place of the address (its `daoip-2:<DAO Name>:proposal:<id>` form is only for bare ids);
  - activity: `eip155:1:<tx hash>:<log index>` on chain, `https://snapshot.org/#/superbenefit.eth?voteId=<snapshot id>` off chain (the spec defines no format).
- **Complete documents.** DAOIP-2 has no paging, so every list route returns the whole list with no required parameters. The data is small (57 members, a few dozen proposals); the proposal list carries summaries, not descriptions.
- **Empty fields are omitted,** never `null` or `""` (for example `discussionURI`, which we do not have).
- **Proposal fields:** `name` is the title; `contentURI` is `ipfs://<metadata CID>` (the Snapshot URL for legacy ones); `status` is our status from §4 verbatim (the spec leaves it free text), or Snapshot's `state`; `calls` are `{ type: "CallDataEVM", operation: "call", from: <DAO>, to, value, data }` with raw calldata.
- **Proposal type:** DAOIP-4's `"proposal-type"` field, spelled and valued exactly as DAOIP-4 has it, resolved as in §4 and omitted when unknown.
- **Contracts listed:** the DAO, every installed plugin, their helpers (the token) and condition contracts. Not the PluginSetupProcessor, which is Aragon's.
- **Governance document:** generated from the same data: each body, its settings, its members count and its permissions in plain language, then links to the agreements and policies on the site (`SITE_URL`). It is the standard's human-readable counterpart to R1.
- **Extensions** follow the spec's own rules, which invite them ("the choice of JSON-LD allows for easier extension"; "we encourage extensions of the Membership JSON-LD Schema"):
  - they are extra fields on the standard objects, never changes to a standard field;
  - a field ending in `URI` on the daoURI document must dereference to a JSON-LD object holding the same key without the suffix. `bodiesURI` and `statusURI` do exactly that; nothing else of ours ends in `URI`;
  - no extension uses a name the DAOIPs define: `members`, `proposals`, `activityLog`, `governance`, `contracts` on the daoURI document (those would mean an embedded standard document), `attestationIssuersURI`, `grantPoolsURI`, `legalURI`, `taxURI`.
- **Extension fields:**
  - every document: `asOf` (block and time);
  - daoURI: `homepage` (the site);
  - member: `address`, `ensName`, `memberships: [{ body, role, weight, balance, delegate, evidence }]`;
  - body (in the bodies document): `settings`, `permissions`, each permission with its `evidence` (the grant's tx and log index);
  - proposal: `slug`, `body`, `source`, `proposalTypeSource`, `executable`, `summary`, `tally`, `startDate`, `endDate`, `evidence` (tx and log index for creation and execution), `links` (Aragon app or Snapshot), and on the detail route `description`, `actions` (decoded with the vendored ABIs; raw when unknown) and `activities`;
  - activity: `kind`, `option`, `weight`, `current`, `block`, `time`, `tx`, `logIndex`.
- **Compliance is tested.** There is no official validator, so the repo holds Zod schemas of the standard fields written from the spec, separate from the route schemas. CI runs every list route's output through them and checks every id against the formats above.

### Other DAOIPs

All were read against this design (`metagov/daostar` `DAOIPs/`, DAOIP-1 to DAOIP-10; DAOIP-2 is in Review, the rest are Draft, which is why only DAOIP-2 and DAOIP-4 are relied on).

| DAOIP | What it adds | Here |
|---|---|---|
| 3 Attestations | `attestationIssuersURI`, required only of DAOs that claim DAOIP-3 | Not claimed; field absent. |
| 4 Proposal types | `proposal-type` on proposals (`treasury/grant`, `metagov/small-change`, …) | **Used:** the Proposal Policy adopts these categories. Only DAOIP-4's own values are emitted. |
| 5 Grants | `grantPoolsURI` | Not applicable. |
| 6 daoURI via ENS | a `daoURI` text record | Not available (see Registration). |
| 7 EAS schema registry | schemas for DAOIP-3 attestations | Not applicable. |
| 8 Security controls | recommended governance controls, not an API | Not applicable to the server. |
| 9 Legal, 10 Tax | `legalURI`, `taxURI` | Not published. |

### Registration

The DAO contract implements `IERC4824`, and its `daoURI()` is currently empty. After deploy, a General Circle proposal calls `setDaoURI("https://<server domain>/v1/dao")` (Admin, GCP and CELL can; token voting cannot). The sync decodes the DAO's `NewURI` event, and `/v1/status` reports whether the on-chain value points at this server. Once it is set, anyone can call `logRegistration(dao)` on DAOstar's ERC-4824 index (`0x4f2c…00fa`) to announce it; that is one optional transaction. ENS registration (DAOIP-6) is not available: `sb.dao.eth` records are controlled by Aragon's registrar.

### Serving

- Content type `application/json` (`text/markdown` for the governance document).
- Descriptions are returned as stored: already sanitized HTML.
- `Cache-Control: public, max-age=60, stale-if-error=86400` (no `s-maxage` or `must-revalidate`, which would switch the stale behaviour off). Workers Cache also covers the site's calls through the service binding. The short `max-age` keeps it from adding to the site's page cache; `stale-if-error` is what keeps the site working when the server or D1 is down. A 5xx response is sent with `Cache-Control: no-store`, so an error never replaces the last good copy.

**Cheap requests:** each handler is one or two D1 queries. The slug parameter is validated; responses are not re-validated at request time (they were validated when written). `openapi.json` is generated at build time (`npm run openapi`), committed, and served as a static module; CI fails if it is out of date.

**Security:** `GET`/`HEAD` only; the only parameter is the proposal slug, pattern-matched; handlers read D1 only, so a request can never cause an upstream call; CORS `*` without credentials; one JSON error shape with no upstream details; no secrets.

**Code layout:** `src/index.ts` (fetch + scheduled), `src/api/` (one module per DAOIP-2 resource: `dao`, `members`, `proposals`, `activity`, `contracts`, `governance`, plus `status`; `daoip2.ts` holds the standard's schemas), `src/sync/` (`rpc`, `logs`, `discovery`, `apply`, `status`, `ipfs`, `ens`, `sync`), `src/db/`, `data/snapshot.json`, `abi/`, `migrations/`, `scripts/export-snapshot.ts`. Dependencies: `hono`, `@hono/zod-openapi`, `zod`, `viem`, `multiformats`, `@ipld/dag-pb`, `ipfs-unixfs`, `sanitize-html`.

---

## 7. Site (`governance-site`)

- **Rebuild on Astro 7 + Starlight + `@astrojs/cloudflare`.** Keep the submodule, the domain and the design tokens. Drop the Snapshot loader, the custom sidebar and page frame, and the debug pages.
- **Rendering mode:** Astro's default (static) output with the Cloudflare adapter. Agreements and policies are prerendered (Starlight's default `prerender: true`). Governance routes set `export const prerender = false` and render inside `<StarlightPage>`, with a fixed sidebar (Governance, Proposals, Members, Agreements, Policies). The adapter is configured with `session: false`, so it does not provision a KV namespace.
- **Live collections** (`src/live.config.ts`): `bodies`, `proposals`, `members`, `activities` and `status`, mirroring the server's documents and all backed by one live loader, `src/loaders/governance.ts`.
  - The loader is the only code that knows the server. It calls the `GOVERNANCE` service binding (`import { env } from 'cloudflare:workers'`), or `GOVERNANCE_URL` in local dev.
  - `loadCollection` fetches the whole document and filters it in the loader (`getLiveCollection('proposals', { body: 'gcp', status: 'ACTIVE', type: 'treasury/grant' })`); the documents are small and cached. `loadEntry` fetches `/v1/proposals/{slug}` for a proposal and picks from the document for a body or member.
  - Types come from `/v1/openapi.json` (`npm run api:types`) through the `LiveLoader<…>` generics, so there is no second schema in the site.
  - Each entry returns a `cacheHint`: `tags` (`proposals`, `proposal:GCP-1`, `members`, …) and `lastModified` (the server's `synced_at`).
  - Loader errors (server down, entry not found) come back as `error` from `getLiveEntry` / `getLiveCollection`; pages render a 404 or a "data unavailable" state.
- **Caching:** Astro route caching with the Cloudflare provider (`cache: { provider: cacheCloudflare() }`, which turns on Workers Cache for the site).
  - `routeRules` give every governance route `{ maxAge: 300, swr: 600 }`; pages also pass the loader's `cacheHint` to `Astro.cache.set()`.
  - Every governance page uses that one rule, so the data-age line and warning on any page are at most a few minutes old.
  - The Cloudflare provider is still marked experimental, so Astro and the adapter are pinned to exact versions. If it changes, the fallback is the same thing done by hand: a `Cache-Control` header and `"cache": { "enabled": true }` in `wrangler.jsonc`.
  - No purge on sync in v1: pages expire within 5 min and the sync runs every 15 min.
- **Pages:** `/governance`, `/governance/[body]`, `/proposals`, `/proposals/[slug]`, `/members`, `/members/[address]`. `/governance` links to the daoURI for other tools.
- **Proposal list:** filter by body, status and proposal type.
- **Proposal page:** status, proposal type, tally, votes, decoded actions, the description (server-sanitized, rendered as is), evidence links (Etherscan and Blockscout for each tx and log), and "Open in Aragon" for Aragon proposals.
- **Body page:** settings, members, and permissions in plain language, including "anyone can…" grants and what each condition currently allows, each with its evidence links.
- **Member page:** memberships with evidence links, and the member's votes from the `activities` collection.
- **Data age:** every governance page shows "as of block N, time". A warning banner shows if `synced_at` is more than 2 h old or `last_error` is set.
- Pages render fully without JavaScript (R9).
- **License:** MIT.

---

## 8. Failure behaviour

| Failure | Effect |
|---|---|
| One RPC down | The next provider in `RPC_URLS` that can serve the request takes its place. |
| Two providers disagree, or fewer than two can serve a range | The run applies nothing; data ages and the banner shows it. |
| Finality stalls | `F` does not advance; runs exit early; data ages and the banner shows it. |
| A totals or membership check fails | `last_error` is set and the banner shows it; the next rebuild clears it if the check passes. |
| A run crashes or overlaps | Events and cursor move together, so the next run resumes from the cursor; the lease stops two runs applying at once. |
| IPFS down | "Metadata pending", retried each run. |
| Server or D1 down | The site's cached pages keep serving; on a page miss, the server's Workers Cache returns its last API responses for up to a day (`stale-if-error`), across deploys. A route never requested before has nothing to fall back on and shows "data unavailable". Agreements and policies are static. |
| Unknown plugin or build | Listed on `/v1/status`; supported by adding its ABI and redeploying. |

Failures are diagnosed from Workers Logs; each run logs one structured summary line.

---

## 9. Build order

**Server**

1. Fresh scaffold: wrangler config (§2 settings), the migration, test setup with the Workers Vitest pool. The proof-of-concept code is removed.
2. RPC layer: provider list with capabilities, finalized pin, adaptive chunked `getLogs`, two-provider hash check, Multicall3 with state fallback.
3. Trimmed ABIs and event decoding (§4 event table).
4. Discovery: the watch list from PluginSetupProcessor and `Granted` events, plugin identification, unsupported builds.
5. Rebuilding plugins, settings, members and permissions (with condition state) from events, and the on-chain checks.
6. Proposals and activities from events, status from getters (§4 table), the `execute` simulation, numbering, and action decoding.
7. IPFS metadata with raw-block verification and description sanitizing; proposal types (declared, then derived); ENS names.
8. `sync()` and the cron: lease, cursor, atomic per-chunk writes, early exits, rebuild-on-change, `sync_state`, the log line.
9. The DAOIP-2 API: the six standard documents, the three extension routes, the standard's schemas with the compliance tests, the committed OpenAPI document and caching headers.
10. Snapshot export script, the committed `data/snapshot.json`, and serving it in the proposals, activity and detail routes with `-L` slugs.
11. Deploy on the server's domain, backfill, and a one-time comparison of every proposal, member list and permission against the Aragon app and the fixtures. Then draft the General Circle proposal that registers the daoURI.

**Site**

12. Astro 7 + Starlight scaffold with agreements and policies from the submodule, plus one on-demand `<StarlightPage>` route to prove the rendering mode. CI runs `astro check` and the build.
13. The governance live loader and live collections, generated types, the service binding and route caching.
14. Governance and body pages.
15. Proposal list and proposal page.
16. Member list and member page.
17. Data-age banner, then cut-over on the existing domain. The old site's proposal URLs redirect to their `-L` pages through a static redirect map committed with the site.

---

## 10. Decisions

| Decision | Value |
|---|---|
| Platform | Cloudflare Workers (Paid) + D1; 2 Workers, 1 database, 1 Cron Trigger; no Workflows, Queues, Durable Objects, KV or R2 |
| Data source | Ethereum via keyless public RPCs; no Aragon API, no Cloudflare Web3 gateway, no light client, no block explorer API |
| Sync | one cron, every 15 min, reads at the finalized block; idle runs exit after the pin; rebuild only when events arrive |
| Discovery | PluginSetupProcessor events and `Granted` conditions; watch from the prepare block |
| Verification | two-provider log hash, on-chain membership and totals checks, IPFS content hash, evidence links; no proofs |
| Voting power | delegated votes, from `DelegateVotesChanged` |
| Sanitizing | on the server, when a proposal row is built; raw verified metadata is kept |
| API | DAOIP-2 (`daoip-2.md`, 2025-07-15): daoURI plus members, proposals, activity log, contracts and governance documents; complete lists; our data as extension fields |
| Proposal types | DAOIP-4 `proposal-type`: declared in the description, else derived from actions, else omitted and reported |
| Registration | on-chain `daoURI()` set by a General Circle proposal; no ENS record |
| Server ↔ site | the same API over a service binding (`fetch`), read by Astro live collections through one loader |
| Caching | Workers Cache on both Workers; the server's shared across versions |
| Site rendering | static output; governance routes on demand in `<StarlightPage>`, cached with Astro route caching (`cacheCloudflare`) |
| Snapshot | static: exported once to a committed JSON file and served from the bundle; slugs `1-L` … `16-L` |
| Proposal templates | in the governance repository, one per DAOIP-4 category, each carrying its type line |
| Site license | MIT |
