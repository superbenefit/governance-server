import { env } from "cloudflare:workers";
import { type AbiEvent, type Hex, encodeAbiParameters, encodeEventTopics, keccak256, toBytes, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { daoAbi, executeSelectorConditionAbi } from "../abi";
import { REBUILD_VERSION, derive, rebuild } from "../src/sync/apply";
import { DAO_ADDRESS } from "../src/sync/dao";
import { ALLOW_FLAG, decodeTimed, type TimedEvent } from "../src/sync/discovery";
import { rpcLog } from "../src/sync/events";
import { ANY_ADDR, type ConditionState, type PermissionRow, conditionState, derivePermissions } from "../src/sync/permissions";
import history from "./fixtures/aragon/history.json";

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string };
const BLOCKS: Record<string, { hash: string; timestamp: number }> = history.blocks;
const LAST = history.toBlock;

const SBP = "0x59e266d8d2715773ec640dd7b1edac507929efd8";
const GCP = "0x05e781bda6365d97bf80bf053e39d9490d1e6020";
const CONDITION = "0x42560cc7427b3814b5e32b3172b3db781fa8337e";
const ZERO = "0x0000000000000000000000000000000000000000";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";

const EXECUTE_PERMISSION_ID = keccak256(toBytes("EXECUTE_PERMISSION"));
const EXECUTE_PROPOSAL_PERMISSION_ID = keccak256(toBytes("EXECUTE_PROPOSAL_PERMISSION"));
const PERMISSION = keccak256(toBytes("TEST_PERMISSION"));
const SET_METADATA = toFunctionSelector("setMetadata(bytes)");

const hex = (n: number): Hex => `0x${n.toString(16)}`;
const pad = (value: string): Hex => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
const timed = (log: RawLog) => ({ ...rpcLog.parse(log), time: BLOCKS[String(Number(log.blockNumber))]?.timestamp ?? 1_800_000_000 + Number(log.blockNumber) });
const HISTORY: TimedEvent[] = decodeTimed((history.logs as RawLog[]).map(timed));

let nextLog = 0;
/** A synthetic event encoded with viem and decoded like a real log, after the fixture's last block. */
function event(abi: readonly unknown[], eventName: string, args: Record<string, unknown>, address: string, block = LAST + 1): TimedEvent {
	const abiEvent = (abi as AbiEvent[]).find((item) => item.type === "event" && item.name === eventName) as AbiEvent;
	const topics = encodeEventTopics({ abi: [abiEvent], eventName, args } as never) as Hex[];
	const body = abiEvent.inputs.filter((input) => !input.indexed);
	const logIndex = nextLog++;
	const raw: RawLog = {
		address,
		topics,
		data: encodeAbiParameters(body, body.map((input) => args[input.name as string])),
		blockNumber: hex(block),
		blockHash: pad(hex(block)),
		transactionHash: pad(hex(block * 10_000 + logIndex)),
		logIndex: hex(logIndex),
	};
	const [decoded] = decodeTimed([timed(raw)]);
	return decoded as TimedEvent;
}

const granted = (where: string, who: string, condition: string = ALLOW_FLAG, permissionId: Hex = PERMISSION) =>
	event(daoAbi, "Granted", { permissionId, here: DAO_ADDRESS, where, who, condition }, DAO_ADDRESS);
const revoked = (where: string, who: string, permissionId: Hex = PERMISSION) =>
	event(daoAbi, "Revoked", { permissionId, here: DAO_ADDRESS, where, who }, DAO_ADDRESS);
const selector = (name: "SelectorAllowed" | "SelectorDisallowed", value: Hex, where: string = DAO_ADDRESS) =>
	event(executeSelectorConditionAbi, name, { selector: value, where }, CONDITION);

const find = (rows: PermissionRow[], where: string, who: string, permissionId: Hex = PERMISSION) =>
	rows.filter((r) => r.where_addr === where && r.who_addr === who && r.permission_id === permissionId);
const stateOf = (row: PermissionRow | undefined): ConditionState => JSON.parse(row?.condition_state ?? "null") as ConditionState;

describe("permissions", () => {
	it("Granted, Revoked, Granted for the same triple gives one row with the second grant's tx and log index", () => {
		const first = granted(GCP, A);
		const revoke = revoked(GCP, A);
		const second = granted(GCP, A);
		const rows = find(derivePermissions([second, first, revoke]), GCP, A);
		expect(rows).toEqual([
			{ where_addr: GCP, who_addr: A, permission_id: PERMISSION, condition_addr: null, condition_state: null, granted_tx: second.tx, granted_log_index: second.log_index },
		]);
		expect(second.tx).not.toBe(first.tx);
	});

	it("Granted then Revoked gives no row; other triples are unaffected", () => {
		const rows = derivePermissions([granted(GCP, A), granted(GCP, B), revoked(GCP, A)]);
		expect(find(rows, GCP, A)).toEqual([]);
		expect(find(rows, GCP, B).length).toBe(1);
		// The events' order of arrival does not matter: they are sorted by block and log index.
		const later = granted(GCP, A);
		const revoke = revoked(GCP, A);
		expect(find(derivePermissions([revoke, later]), GCP, A)).toEqual([]);
	});

	it("a grant with condition ALLOW_FLAG (or address(0)) has a null condition_addr and condition_state", () => {
		const rows = derivePermissions([granted(GCP, A, ALLOW_FLAG), granted(GCP, B, ZERO)]);
		expect(find(rows, GCP, A)[0]).toMatchObject({ condition_addr: null, condition_state: null });
		expect(find(rows, GCP, B)[0]).toMatchObject({ condition_addr: null, condition_state: null });
	});

	it("a grant to ANY_ADDR keeps who_addr equal to ANY_ADDR", () => {
		const rows = derivePermissions([granted(GCP, ANY_ADDR)]);
		expect(find(rows, GCP, ANY_ADDR)).toHaveLength(1);
		expect(find(rows, GCP, ANY_ADDR)[0]?.who_addr).toBe("0xffffffffffffffffffffffffffffffffffffffff");
	});

	it("leaves condition_state null for a condition that is not a selector condition", () => {
		const helper = "0x9c1791393f8ebecef9d752bbad5b4645c8378181";
		const row = find(derivePermissions([granted(GCP, ANY_ADDR, helper)]), GCP, ANY_ADDR)[0];
		expect(row).toMatchObject({ condition_addr: helper, condition_state: null });
		// Named a condition by discovery, it has a state even before any event.
		const known = find(derivePermissions([granted(GCP, A, CONDITION)], new Map([[CONDITION, "condition" as const]])), GCP, A)[0];
		expect(stateOf(known)).toEqual({ selectors: [], nativeTransfers: [] });
	});

	it("ignores Granted and Revoked that the DAO did not emit", () => {
		const foreign = event(daoAbi, "Granted", { permissionId: PERMISSION, here: GCP, where: GCP, who: A, condition: ALLOW_FLAG }, GCP);
		expect(derivePermissions([foreign])).toEqual([]);
	});

	it("with condition 0x4256…337e, SelectorAllowed(setMetadata) lists only setMetadata, and a later SelectorDisallowed empties it", () => {
		const grant = granted(SBP, DAO_ADDRESS, CONDITION, EXECUTE_PERMISSION_ID);
		const allowed = selector("SelectorAllowed", SET_METADATA);
		const withAllowed = derivePermissions([grant, allowed]);
		const row = find(withAllowed, SBP, DAO_ADDRESS, EXECUTE_PERMISSION_ID)[0];
		expect(row?.condition_addr).toBe(CONDITION);
		expect(stateOf(row)).toEqual({ selectors: [{ where: DAO_ADDRESS, selector: SET_METADATA, function: "setMetadata" }], nativeTransfers: [] });

		const disallowed = selector("SelectorDisallowed", SET_METADATA);
		const emptied = find(derivePermissions([grant, allowed, disallowed]), SBP, DAO_ADDRESS, EXECUTE_PERMISSION_ID)[0];
		expect(stateOf(emptied)).toEqual({ selectors: [], nativeTransfers: [] });
	});

	it("tracks native transfers, and unknown targets or selectors keep a null function name", () => {
		const events = [
			event(executeSelectorConditionAbi, "NativeTransfersAllowed", { where: B }, CONDITION),
			event(executeSelectorConditionAbi, "NativeTransfersAllowed", { where: A }, CONDITION),
			event(executeSelectorConditionAbi, "NativeTransfersDisallowed", { where: B }, CONDITION),
			selector("SelectorAllowed", "0x12345678", A),
			selector("SelectorAllowed", "0xdeadbeef"),
			// Another contract's events do not count.
			event(executeSelectorConditionAbi, "SelectorAllowed", { selector: SET_METADATA, where: A }, B),
		];
		expect(conditionState(CONDITION, events)).toEqual({
			selectors: [
				{ where: A, selector: "0x12345678", function: null },
				{ where: DAO_ADDRESS, selector: "0xdeadbeef", function: null },
			],
			nativeTransfers: [A],
		});
	});

	it("derives the DAO's real permissions from its history, with evidence on every row", () => {
		const { permissions } = derive(HISTORY, new Map());
		const granteds = HISTORY.filter((e) => e.name === "Granted").length;
		const revokeds = HISTORY.filter((e) => e.name === "Revoked").length;
		expect(permissions.length).toBe(granteds - revokeds);
		for (const row of permissions) {
			expect(row.granted_tx).toMatch(/^0x[0-9a-f]{64}$/);
			expect(Number.isInteger(row.granted_log_index)).toBe(true);
			const evidence = HISTORY.find((e) => e.tx === row.granted_tx && e.log_index === row.granted_log_index);
			expect(evidence?.name).toBe("Granted");
		}
		// ANY_ADDR may execute passed proposals on the three non-admin plugins (§3).
		const anyone = permissions.filter((r) => r.who_addr === ANY_ADDR && r.permission_id === EXECUTE_PROPOSAL_PERMISSION_ID);
		expect(anyone.map((r) => r.where_addr).sort()).toEqual([GCP, "0xebfe24114b17c662181447ae7176063c09148bf7", SBP].sort());
		// SBP's execute permission on the DAO is guarded by the condition, which allows only setMetadata.
		const guarded = find(permissions, DAO_ADDRESS, SBP, EXECUTE_PERMISSION_ID)[0];
		expect(guarded?.condition_addr).toBe(CONDITION);
		expect(stateOf(guarded)).toEqual({ selectors: [{ where: DAO_ADDRESS, selector: SET_METADATA, function: "setMetadata" }], nativeTransfers: [] });
		expect(permissions.filter((r) => r.condition_state !== null)).toEqual([guarded]);
		// The plugins' own helper conditions on ANY_ADDR's EXECUTE_PROPOSAL are kept, without a selector state.
		const helperConditions = permissions.filter((r) => r.condition_addr !== null && r.condition_addr !== CONDITION);
		expect(helperConditions.length).toBeGreaterThan(0);
		for (const row of helperConditions) expect(row.condition_state).toBeNull();
	});
});

describe("rebuild permissions", () => {
	const write = async (events: TimedEvent[]) => {
		await env.DB.batch([env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM metadata")]);
		await env.DB.batch(
			events.map((e) =>
				env.DB.prepare("INSERT INTO events (block, time, log_index, tx, address, name, args, topics, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
					e.block,
					e.time,
					e.log_index,
					e.tx,
					e.address,
					e.name,
					e.args,
					e.topics,
					e.data,
				),
			),
		);
	};
	const snapshot = async () => (await env.DB.prepare("SELECT * FROM permissions ORDER BY where_addr, who_addr, permission_id").all<PermissionRow>()).results;

	it("replaces permissions identically on every rebuild from the same events, with evidence on every row", async () => {
		expect(REBUILD_VERSION).toBe(4);
		await write([...HISTORY].reverse());
		await rebuild(env.DB);
		const first = await snapshot();
		expect(first).toEqual(derive(HISTORY, new Map()).permissions);
		expect(first.length).toBeGreaterThan(0);
		for (const row of first) {
			expect(row.granted_tx).not.toBe("");
			expect(row.granted_log_index).not.toBeNull();
		}
		await rebuild(env.DB);
		expect(await snapshot()).toEqual(first);
		await write(HISTORY);
		await rebuild(env.DB);
		expect(await snapshot()).toEqual(first);
	});

	it("drops a permission that a later Revoked removes", async () => {
		const guarded = derive(HISTORY, new Map()).permissions.find((r) => r.condition_addr === CONDITION)!;
		await write([...HISTORY, revoked(guarded.where_addr, guarded.who_addr, guarded.permission_id)]);
		await rebuild(env.DB);
		const rows = await snapshot();
		expect(rows.find((r) => r.condition_addr === CONDITION)).toBeUndefined();
		expect(rows.length).toBe(derive(HISTORY, new Map()).permissions.length - 1);
	});
});
