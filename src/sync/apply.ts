// The rebuild of the derived identity, body, member and permission tables
// (docs/PLAN.md §4 Sync step 5, §4 "Derived data", §5 `dao`, `plugins`,
// `members`, `permissions`).
//
// Everything here is a pure function of the stored `events` (in block and log
// order), the verified `metadata` and the stored `proposal_reads`, so a rebuild from the same rows always
// produces the same rows. rebuild() replaces the four tables in one D1
// batch() through rebuildStatements(). Permissions are derived in
// permissions.ts, proposals and activities in proposals.ts (which also joins
// the stored `proposal_reads`, a table the rebuild never writes).
//
// Encodings (the plan is silent on them):
// - `plugins.kind` is the DiscoveredPlugin kind (admin, multisig,
//   tokenVoting), or "unknown" for a repo the vendored ABIs do not cover.
// - `plugins.build` is "<release>.<build>" (e.g. "1.3"), NULL when an update
//   left the version unknown.
// - `plugins.slug` is the body's proposal prefix: "ADMIN" for Admin plugins
//   (they have no on-chain metadata), otherwise the `processKey` of the
//   plugin's verified metadata. `plugins.name` is the metadata's `name`.
//   Both are NULL while that metadata is pending.
// - `plugins.settings` is a JSON object merging, in this order, the args of
//   the plugin's latest MultisigSettingsUpdated, VotingSettingsUpdated and
//   VotingMinApprovalUpdated, plus `targetConfig` from its latest TargetSet;
//   values keep the events.args encoding (integers as decimal strings). NULL
//   when the plugin logged none of them.
// - `members.role` is "admin", "signer" or "holder". `weight` and `balance`
//   are decimal strings of token units (NULL for admins and signers);
//   `delegate` is a lowercase address, NULL when the holder never delegated.
// - `since_tx`/`since_log_index` are the log that started the current
//   membership: the Granted, the MembersAdded, or, for a token holder, the
//   first Transfer or DelegateVotesChanged after which they hold a balance
//   or votes. A member who leaves and comes back gets the later log.

import { type Hex, toBytes } from "viem";
import { actionTargets } from "./actions";
import { DAO_ADDRESS, EXECUTE_PROPOSAL_PERMISSION_ID } from "./dao";
import { type DiscoveredPlugin, SUPPORTED_BUILDS, type TimedEvent, discover, discoveredTargets, isSupported } from "./discovery";
import type { DecodedEvent } from "./events";
import { type PermissionRow, derivePermissions } from "./permissions";
import { declaredType } from "./proposal-type";
import { type ActivityRow, type InvalidTypeDeclaration, type ProposalReadRow, type ProposalRow, deriveProposals } from "./proposals";

/** Bump when the derivation changes, so stored rows are rebuilt (§4 step 5). */
export const REBUILD_VERSION = 5;

/** The fixed proposal prefix of Admin plugins, which have no on-chain metadata (§3). */
export const ADMIN_SLUG = "ADMIN";

/** keccak256("EXECUTE_PROPOSAL_PERMISSION"), defined in dao.ts and re-exported here. */
export { EXECUTE_PROPOSAL_PERMISSION_ID };

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type MemberRole = "admin" | "signer" | "holder";

export interface DaoRow {
	name: string | null;
	description: string | null;
	metadata_cid: string | null;
	dao_uri: string | null;
}

export interface PluginRow {
	address: Hex;
	kind: string;
	build: string | null;
	slug: string | null;
	name: string | null;
	/** JSON object, or null. */
	settings: string | null;
	metadata_cid: string | null;
	supported: 0 | 1;
	installed_block: number | null;
	uninstalled_block: number | null;
	/** JSON array of lowercase addresses. */
	helpers: string;
}

export interface MemberRow {
	plugin: Hex;
	address: Hex;
	role: MemberRole;
	weight: string | null;
	balance: string | null;
	delegate: Hex | null;
	since_tx: Hex;
	since_log_index: number;
}

export interface Derived {
	dao: DaoRow;
	plugins: PluginRow[];
	members: MemberRow[];
	permissions: PermissionRow[];
	proposals: ProposalRow[];
	activities: ActivityRow[];
	/** Slugs of proposals without a type; loadUntyped() reads the same list back from the stored tables. */
	untyped: string[];
	/** Invalid `Proposal type:` declarations; loadInvalidTypes() reads the same list back from the stored tables. */
	invalidTypes: InvalidTypeDeclaration[];
}

/** Verified metadata by CID: the `metadata.json` text of each row. */
export type MetadataByCid = ReadonlyMap<string, string>;

type Args = Record<string, unknown>;
const argsOf = (event: DecodedEvent): Args => JSON.parse(event.args) as Args;
const lower = (value: unknown): Hex => String(value).toLowerCase() as Hex;

const CID = /^[A-Za-z0-9]{10,}$/;

/**
 * The IPFS CID a `MetadataSet`'s `metadata` bytes point to: the bytes are the
 * UTF-8 text `ipfs://<cid>` (the prefix is optional). Null when they are
 * empty, not UTF-8, or not a bare CID. #12 uses the same function to find the
 * CIDs to fetch.
 */
export function metadataCid(bytes: string): string | null {
	if (!/^0x([0-9a-fA-F]{2})*$/.test(bytes)) return null;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(toBytes(bytes as Hex));
	} catch {
		return null;
	}
	const cid = text.trim().replace(/^ipfs:\/\//, "");
	return CID.test(cid) ? cid : null;
}

/** The verified metadata of `cid` as an object, or null when it is pending or not a JSON object. */
function metadataObject(metadata: MetadataByCid, cid: string | null): Args | null {
	const json = cid === null ? undefined : metadata.get(cid);
	return json === undefined ? null : jsonObject(json);
}

/** A metadata.json text as an object, or null when it is not a JSON object. */
function jsonObject(json: string): Args | null {
	try {
		const value: unknown = JSON.parse(json);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Args) : null;
	} catch {
		return null;
	}
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

const byPosition = (a: DecodedEvent, b: DecodedEvent) => a.block - b.block || a.log_index - b.log_index;

/** The DAO row: identity from its latest MetadataSet, daoURI from its latest NewURI. */
export function deriveDao(events: readonly DecodedEvent[], metadata: MetadataByCid): DaoRow {
	let metadataCidValue: string | null = null;
	let daoUri: string | null = null;
	for (const event of events) {
		if (event.address !== DAO_ADDRESS) continue;
		if (event.name === "MetadataSet") metadataCidValue = metadataCid(String(argsOf(event).metadata));
		if (event.name === "NewURI") daoUri = String(argsOf(event).daoURI);
	}
	const content = metadataObject(metadata, metadataCidValue);
	return {
		name: text(content?.name),
		description: text(content?.description),
		metadata_cid: metadataCidValue,
		dao_uri: daoUri,
	};
}

/** The settings events, in the order their args are merged into `plugins.settings`. */
const SETTINGS_EVENTS = ["MultisigSettingsUpdated", "VotingSettingsUpdated", "VotingMinApprovalUpdated", "TargetSet"] as const;

function settingsOf(events: readonly DecodedEvent[]): string | null {
	const latest = new Map<string, Args>();
	for (const event of events) {
		if ((SETTINGS_EVENTS as readonly string[]).includes(event.name)) latest.set(event.name, argsOf(event));
	}
	if (latest.size === 0) return null;
	const settings: Args = {};
	for (const name of SETTINGS_EVENTS) {
		const args = latest.get(name);
		if (!args) continue;
		if (name === "TargetSet") settings.targetConfig = args.newTargetConfig;
		else Object.assign(settings, args);
	}
	return JSON.stringify(settings);
}

function pluginRow(plugin: DiscoveredPlugin, events: readonly DecodedEvent[], metadata: MetadataByCid): PluginRow {
	let cid: string | null = null;
	for (const event of events) if (event.name === "MetadataSet") cid = metadataCid(String(argsOf(event).metadata));
	const content = metadataObject(metadata, cid);
	const admin = plugin.kind === "admin";
	return {
		address: plugin.address,
		kind: plugin.kind ?? "unknown",
		build: plugin.release === null || plugin.build === null ? null : `${plugin.release}.${plugin.build}`,
		slug: admin ? ADMIN_SLUG : slugKey(text(content?.processKey)),
		name: text(content?.name),
		settings: settingsOf(events),
		metadata_cid: cid,
		supported: isSupported(plugin) ? 1 : 0,
		installed_block: plugin.installedBlock,
		uninstalled_block: plugin.uninstalledBlock,
		helpers: JSON.stringify(plugin.helpers),
	};
}

/** A set of members with the log that started each one's current membership. */
class Roster {
	private readonly since = new Map<Hex, DecodedEvent>();
	add(address: Hex, event: DecodedEvent): void {
		if (!this.since.has(address)) this.since.set(address, event);
	}
	remove(address: Hex): void {
		this.since.delete(address);
	}
	has(address: Hex): boolean {
		return this.since.has(address);
	}
	entries(): [Hex, DecodedEvent][] {
		return [...this.since];
	}
}

/** Admins: holders of EXECUTE_PROPOSAL on the Admin plugin, from the DAO's Granted and Revoked. */
function admins(plugin: Hex, daoEvents: readonly DecodedEvent[]): Roster {
	const roster = new Roster();
	for (const event of daoEvents) {
		if (event.name !== "Granted" && event.name !== "Revoked") continue;
		const args = argsOf(event);
		if (lower(args.where) !== plugin || lower(args.permissionId) !== EXECUTE_PROPOSAL_PERMISSION_ID) continue;
		if (event.name === "Granted") roster.add(lower(args.who), event);
		else roster.remove(lower(args.who));
	}
	return roster;
}

/** Signers: MembersAdded minus MembersRemoved. */
function signers(events: readonly DecodedEvent[]): Roster {
	const roster = new Roster();
	for (const event of events) {
		if (event.name !== "MembersAdded" && event.name !== "MembersRemoved") continue;
		for (const member of (argsOf(event).members ?? []) as string[]) {
			if (event.name === "MembersAdded") roster.add(lower(member), event);
			else roster.remove(lower(member));
		}
	}
	return roster;
}

interface Holding {
	balance: bigint;
	votes: bigint;
	delegate: Hex | null;
}

/** Token members: every address with a balance or votes, from the token's events. */
function holders(events: readonly DecodedEvent[]): { roster: Roster; holdings: Map<Hex, Holding> } {
	const roster = new Roster();
	const holdings = new Map<Hex, Holding>();
	const holding = (address: Hex): Holding => {
		let entry = holdings.get(address);
		if (!entry) holdings.set(address, (entry = { balance: 0n, votes: 0n, delegate: null }));
		return entry;
	};
	const settle = (address: Hex, event: DecodedEvent) => {
		const { balance, votes } = holding(address);
		if (address !== ZERO_ADDRESS && (balance !== 0n || votes !== 0n)) roster.add(address, event);
		else roster.remove(address);
	};
	for (const event of events) {
		const args = argsOf(event);
		switch (event.name) {
			case "Transfer": {
				const from = lower(args.from);
				const to = lower(args.to);
				const value = BigInt(String(args.value));
				if (from !== ZERO_ADDRESS) holding(from).balance -= value;
				if (to !== ZERO_ADDRESS) holding(to).balance += value;
				if (from !== ZERO_ADDRESS) settle(from, event);
				if (to !== ZERO_ADDRESS) settle(to, event);
				break;
			}
			case "DelegateVotesChanged": {
				const delegate = lower(args.delegate);
				holding(delegate).votes = BigInt(String(args.newBalance));
				settle(delegate, event);
				break;
			}
			case "DelegateChanged":
				holding(lower(args.delegator)).delegate = lower(args.toDelegate);
				break;
		}
	}
	return { roster, holdings };
}

function memberRows(plugin: Hex, role: MemberRole, roster: Roster, holdings?: Map<Hex, Holding>): MemberRow[] {
	return roster.entries().map(([address, event]) => {
		const holding = holdings?.get(address);
		return {
			plugin,
			address,
			role,
			weight: holding ? holding.votes.toString() : null,
			balance: holding ? holding.balance.toString() : null,
			delegate: holding?.delegate ?? null,
			since_tx: event.tx,
			since_log_index: event.log_index,
		};
	});
}

/** The token-voting plugin's token: its helper at SupportedBuild.tokenHelper. */
function tokenOf(plugin: DiscoveredPlugin): Hex | null {
	const index = SUPPORTED_BUILDS.find((b) => b.kind === plugin.kind && b.tokenHelper !== null)?.tokenHelper;
	return index == null ? null : (plugin.helpers[index] ?? null);
}

/**
 * Derives the `dao`, `plugins`, `members`, `permissions`, `proposals` and
 * `activities` rows from the stored events, metadata and proposal reads.
 * Plugins are in prepare order; members are sorted by plugin then address;
 * permissions by where, who and permission id; proposals in creation order and
 * activities in block and log order.
 */
export function derive(events: readonly TimedEvent[], metadata: MetadataByCid, reads: readonly ProposalReadRow[] = []): Derived {
	const sorted = [...events].sort(byPosition);
	const byAddress = new Map<Hex, DecodedEvent[]>();
	for (const event of sorted) byAddress.set(event.address, [...(byAddress.get(event.address) ?? []), event]);
	const eventsOf = (address: Hex) => byAddress.get(address) ?? [];

	const discovery = discover(sorted);
	const plugins: PluginRow[] = [];
	const members: MemberRow[] = [];
	for (const plugin of discovery.plugins.values()) {
		plugins.push(pluginRow(plugin, eventsOf(plugin.address), metadata));
		if (plugin.kind === "admin") members.push(...memberRows(plugin.address, "admin", admins(plugin.address, eventsOf(DAO_ADDRESS))));
		if (plugin.kind === "multisig") members.push(...memberRows(plugin.address, "signer", signers(eventsOf(plugin.address))));
		if (plugin.kind === "tokenVoting") {
			const token = tokenOf(plugin);
			if (token) {
				const { roster, holdings } = holders(eventsOf(token));
				members.push(...memberRows(plugin.address, "holder", roster, holdings));
			}
		}
	}
	members.sort((a, b) => (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
	const targets = actionTargets(discoveredTargets(discovery));
	const permissions = derivePermissions(sorted, targets);
	const { proposals, activities, untyped, invalidTypes } = deriveProposals(sorted, {
		plugins,
		metadataCid,
		metadataObject: (cid) => metadataObject(metadata, cid),
		reads,
		targets,
	});
	return { dao: deriveDao(sorted, metadata), plugins, members, permissions, proposals, activities, untyped, invalidTypes };
}

/** Reads every stored event with its block time, in block and log order. */
export async function loadEvents(db: D1Database): Promise<TimedEvent[]> {
	const { results } = await db
		.prepare("SELECT block, time, log_index, tx, address, name, args, topics, data FROM events ORDER BY block, log_index")
		.all<TimedEvent>();
	return results;
}

/** Reads the stored `proposal_reads` rows (the rebuild only reads them). */
export async function loadReads(db: D1Database): Promise<ProposalReadRow[]> {
	const { results } = await db
		.prepare("SELECT plugin, proposal_id, status, executable, tally, read_block FROM proposal_reads ORDER BY plugin, proposal_id")
		.all<ProposalReadRow>();
	return results;
}

/** Reads the verified metadata. */
export async function loadMetadata(db: D1Database): Promise<Map<string, string>> {
	const { results } = await db.prepare("SELECT cid, json FROM metadata").all<{ cid: string; json: string }>();
	return new Map(results.map((row) => [row.cid, row.json]));
}

/**
 * One query for both stored type reports (untyped proposals and invalid
 * declarations): every proposal with its type, its plugin's kind and its
 * verified metadata text (NULL while pending). typeReport() turns the rows
 * into the two lists; /v1/status runs it as one of its two queries.
 */
export const TYPE_REPORT_QUERY = `SELECT p.plugin AS plugin, p.proposal_id AS proposal_id, p.slug AS slug,
	p.proposal_type AS proposal_type, pl.kind AS kind, m.json AS json
	FROM proposals p
	LEFT JOIN plugins pl ON pl.address = p.plugin
	LEFT JOIN metadata m ON m.cid = p.metadata_cid`;

/** A row of TYPE_REPORT_QUERY. */
export interface TypeReportRow extends StoredProposal {
	proposal_type: string | null;
	kind: string | null;
	json: string | null;
}

export interface TypeReport {
	/** Slugs of the proposals without a type. */
	untyped: string[];
	invalidTypes: InvalidTypeDeclaration[];
}

/**
 * The rebuild's `untyped` and `invalidTypes` lists as the tables record them,
 * in plugin and proposal id order. §5 has no column for invalid declarations,
 * and none is needed: a declaration depends only on the raw description in
 * the proposal's verified `metadata` row, which is stored and never
 * sanitized, so the same declaredType() the rebuild applies is applied to it
 * here. Admin proposals are skipped, as in the rebuild (their type is always
 * derived), and so are proposals whose metadata is pending.
 */
export function typeReport(rows: readonly TypeReportRow[]): TypeReport {
	const untyped: string[] = [];
	const invalidTypes: InvalidTypeDeclaration[] = [];
	for (const row of [...rows].sort(byPluginAndId)) {
		if (row.proposal_type === null) untyped.push(row.slug);
		if (row.kind === "admin" || row.kind === null || row.json === null) continue;
		const description = jsonObject(row.json)?.description;
		for (const value of declaredType(typeof description === "string" ? description : null).invalid) {
			invalidTypes.push({ slug: row.slug, plugin: row.plugin as Hex, proposal_id: row.proposal_id, value });
		}
	}
	return { untyped, invalidTypes };
}

/** Reads typeReport() from the stored tables with one query. */
export async function loadTypeReport(db: D1Database): Promise<TypeReport> {
	const { results } = await db.prepare(TYPE_REPORT_QUERY).all<TypeReportRow>();
	return typeReport(results);
}

/** Slugs of the stored proposals without a type: the rebuild's `untyped` list as the tables record it. */
export async function loadUntyped(db: D1Database): Promise<string[]> {
	return (await loadTypeReport(db)).untyped;
}

/** The invalid `Proposal type:` declarations of the stored proposals: the rebuild's `invalidTypes`. */
export async function loadInvalidTypes(db: D1Database): Promise<InvalidTypeDeclaration[]> {
	return (await loadTypeReport(db)).invalidTypes;
}

interface StoredProposal {
	plugin: string;
	proposal_id: string;
	slug: string;
}

function byPluginAndId(a: StoredProposal, b: StoredProposal): number {
	if (a.plugin !== b.plugin) return a.plugin < b.plugin ? -1 : 1;
	const x = BigInt(a.proposal_id);
	const y = BigInt(b.proposal_id);
	return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The statements that replace `dao`, `plugins`, `members`, `permissions`,
 * `proposals` and `activities` with `derived`, and set
 * `sync_state.checks_pending` in the same batch.
 */
export function rebuildStatements(db: D1Database, derived: Derived): D1PreparedStatement[] {
	const { dao } = derived;
	return [
		db.prepare("DELETE FROM dao"),
		db.prepare("DELETE FROM plugins"),
		db.prepare("DELETE FROM members"),
		db.prepare("DELETE FROM permissions"),
		db.prepare("DELETE FROM proposals"),
		db.prepare("DELETE FROM activities"),
		db.prepare("INSERT INTO dao (name, description, metadata_cid, dao_uri) VALUES (?, ?, ?, ?)").bind(dao.name, dao.description, dao.metadata_cid, dao.dao_uri),
		...derived.plugins.map((p) =>
			db
				.prepare(
					"INSERT INTO plugins (address, kind, build, slug, name, settings, metadata_cid, supported, installed_block, uninstalled_block, helpers) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.bind(p.address, p.kind, p.build, p.slug, p.name, p.settings, p.metadata_cid, p.supported, p.installed_block, p.uninstalled_block, p.helpers),
		),
		...derived.members.map((m) =>
			db
				.prepare("INSERT INTO members (plugin, address, role, weight, balance, delegate, since_tx, since_log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(m.plugin, m.address, m.role, m.weight, m.balance, m.delegate, m.since_tx, m.since_log_index),
		),
		...derived.permissions.map((p) =>
			db
				.prepare(
					"INSERT INTO permissions (where_addr, who_addr, permission_id, condition_addr, condition_state, granted_tx, granted_log_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.bind(p.where_addr, p.who_addr, p.permission_id, p.condition_addr, p.condition_state, p.granted_tx, p.granted_log_index),
		),
		...derived.proposals.map((p) =>
			db
				.prepare(
					"INSERT INTO proposals (plugin, proposal_id, slug, status, executable, proposal_type, proposal_type_source, title, summary, description, actions, tally, start_date, end_date, created_tx, executed_tx, metadata_cid, read_block) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.bind(
					p.plugin,
					p.proposal_id,
					p.slug,
					p.status,
					p.executable,
					p.proposal_type,
					p.proposal_type_source,
					p.title,
					p.summary,
					p.description,
					p.actions,
					p.tally,
					p.start_date,
					p.end_date,
					p.created_tx,
					p.executed_tx,
					p.metadata_cid,
					p.read_block,
				),
		),
		...derived.activities.map((a) =>
			db
				.prepare("INSERT INTO activities (kind, proposal_slug, member, option, weight, current, block, time, tx, log_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(a.kind, a.proposal_slug, a.member, a.option, a.weight, a.current, a.block, a.time, a.tx, a.log_index),
		),
		// The rebuilt members and totals are checked against the chain once the cursor reaches F (checks.ts).
		db.prepare("UPDATE sync_state SET checks_pending = 1"),
	];
}

/**
 * Recomputes the derived tables from `events`, `metadata` and
 * `proposal_reads`, replacing them in one batch(). `proposal_reads` is only read.
 */
export async function rebuild(db: D1Database): Promise<Derived> {
	const [events, metadata, reads] = await Promise.all([loadEvents(db), loadMetadata(db), loadReads(db)]);
	const derived = derive(events, metadata, reads);
	await db.batch(rebuildStatements(db, derived));
	return derived;
}

// A process key becomes a proposal slug's prefix and a URL segment, so only
// plain letters and digits are accepted; anything else falls back to the
// plugin's address, as while the metadata is pending.
function slugKey(key: string | null): string | null {
	return key !== null && /^[A-Za-z0-9]{1,64}$/.test(key) ? key : null;
}
