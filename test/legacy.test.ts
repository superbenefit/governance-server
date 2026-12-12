/// <reference types="vite/client" />
// Legacy Snapshot records (#21, docs/PLAN.md §4 "Snapshot"): the export
// script against a mocked Snapshot API, the committed data/snapshot.json, and
// the records served on /api/v1/proposals, /api/v1/proposals/{slug} and /api/v1/activity
// from the bundle, with no D1 row and no outbound request.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import committedText from "../data/snapshot.json?raw";
import {
	PROPOSALS_QUERY,
	SNAPSHOT_GRAPHQL_URL,
	SPACE_QUERY,
	VOTES_QUERY,
	buildExport,
	exportSnapshot,
	type Fetch,
	serializeExport,
	snapshotExport,
	type SnapshotExport,
} from "../scripts/export-snapshot";
import { activityLogResponse } from "../src/api/activity";
import { CONTEXT, SNAPSHOT_PROPOSAL_ID_PATTERN, SNAPSHOT_VOTE_ID_PATTERN, complianceProblems, emptyFields, isChecksummedCaip10 } from "../src/api/daoip2";
import { CACHE_CONTROL } from "../src/api/http";
import { SNAPSHOT, choiceLabel, legacyActivities, legacyDescription, legacyDetailOf, legacyProposals, snapshotPageUrl } from "../src/api/legacy";
import { proposalDetailResponse, proposalsResponse } from "../src/api/proposals";
import worker from "../src/index";

type Json = Record<string, unknown>;

const hex = (byte: string) => `0x${byte.repeat(32)}`;
const P1 = hex("a1");
const P2 = "QmPj8MMEtqyKmPTZMJAMhfJGDRKmPHtdDybuBKhfr6VQyf";
const P3 = hex("a3");
const VOTER_A = "0x4F1797977dcd92D7Fa7ef01341120225D8F7dAE2";
const VOTER_B = "0x66ab0bc088212195b0d9e9feb12f3f93ff6f8ff1";

/** A synthetic Snapshot API: three proposals (one with a type declaration) and four votes, each as the GraphQL API returns them. */
function apiProposal(id: string, created: number, votes: number, extra: Json = {}): Json {
	return {
		id,
		ipfs: id.startsWith("Qm") ? id : "bafkreidkbgmbewfdkdtouc5nskwhtpmxb7cwlcmq5gmqqcdbt5mjas6qx4",
		author: VOTER_A,
		created,
		start: created,
		end: created + 100,
		snapshot: 14_000_000 + created,
		state: "closed",
		type: "basic",
		title: `Proposal ${created}`,
		body: "Body",
		choices: ["For", "Against", "Abstain"],
		scores: [10, 0, 2.5],
		scores_total: 12.5,
		votes,
		discussion: "",
		...extra,
	};
}
function apiVote(id: string, proposal: string, created: number, choice: number, voter = VOTER_A): Json {
	return { id, ipfs: "QmX3hyLk9ze4q57PmvCYV7pX9Sw3FXcUiPtYS4sLs95K7M", voter, created, choice, vp: 25000, reason: "", proposal: { id: proposal } };
}
const API_PROPOSALS = [
	apiProposal(P3, 300, 1, { body: "Intro\n\nProposal type: treasury/grant\n\n<script>alert(1)</script> & more" }),
	apiProposal(P1, 100, 2),
	apiProposal(P2, 200, 1),
];
const API_VOTES = [
	apiVote(hex("b4"), P3, 310, 2, VOTER_B),
	apiVote(hex("b1"), P1, 110, 1),
	apiVote("QmY2tFVbVc7qQMazSHk38aBRXy9ZyPiH32k5MgiFoMHWSu", P2, 210, 3),
	apiVote(hex("b2"), P1, 120, 2, VOTER_B),
];

interface GraphqlCall {
	query: string;
	variables: { space: string; first?: number; skip?: number };
}

/** A mocked Snapshot GraphQL endpoint over the synthetic records; records every request. */
function mockSnapshot(proposals: Json[] = API_PROPOSALS, votes: Json[] = API_VOTES, count = proposals.length): { fetch: Fetch; calls: GraphqlCall[] } {
	const calls: GraphqlCall[] = [];
	const fetchFn: Fetch = async (input, init) => {
		expect(input).toBe(SNAPSHOT_GRAPHQL_URL);
		const call = JSON.parse(String(init?.body)) as GraphqlCall;
		calls.push(call);
		const page = (list: Json[]) => list.slice(call.variables.skip, (call.variables.skip ?? 0) + (call.variables.first ?? 0));
		const data =
			call.query === SPACE_QUERY
				? { space: { id: call.variables.space, proposalsCount: count } }
				: call.query === PROPOSALS_QUERY
					? { proposals: page(proposals) }
					: { votes: page(votes) };
		return Response.json({ data });
	};
	return { fetch: fetchFn, calls };
}

async function request(path: string): Promise<Response> {
	const ctx = createExecutionContext();
	const req = new Request(`https://governance-server.test${path}`) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(req, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function getJson(path: string): Promise<{ response: Response; body: Json }> {
	const response = await request(path);
	return { response, body: JSON.parse(await response.text()) as Json };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("scripts/export-snapshot.ts", () => {
	it("pages through the space and writes proposals and votes in creation order", async () => {
		const { fetch, calls } = mockSnapshot();
		const data = await exportSnapshot(fetch, 2);
		expect(data.space).toBe("superbenefit.eth");
		expect(data.proposals.map((p) => p.id)).toEqual([P1, P2, P3]);
		expect(data.votes.map((v) => v.created)).toEqual([110, 120, 210, 310]);
		expect(data.votes[0]!.proposal).toBe(P1);
		// The space, then proposals in pages of 2 (2 + 1), then votes (2 + 2 + an empty page).
		expect(calls.map((c) => [c.query === SPACE_QUERY ? "space" : c.query === PROPOSALS_QUERY ? "proposals" : "votes", c.variables.skip ?? null])).toEqual([
			["space", null],
			["proposals", 0],
			["proposals", 2],
			["votes", 0],
			["votes", 2],
			["votes", 4],
		]);
		for (const call of calls) expect(call.variables.space).toBe("superbenefit.eth");
		expect(snapshotExport.parse(data)).toEqual(data);
	});

	it("reproduces the same bytes on every run, whatever order the API returns", async () => {
		const first = serializeExport(await exportSnapshot(mockSnapshot().fetch));
		const second = serializeExport(await exportSnapshot(mockSnapshot([...API_PROPOSALS].reverse(), [...API_VOTES].reverse()).fetch));
		expect(second).toBe(first);
		expect(first.endsWith("}\n")).toBe(true);
		expect(first).not.toMatch(/fetched|exported/i);
	});

	it("fails when the totals differ from Snapshot's own counts", async () => {
		await expect(exportSnapshot(mockSnapshot(API_PROPOSALS, API_VOTES, 4).fetch)).rejects.toThrow(/expected 4 proposals, got 3/);
		await expect(exportSnapshot(mockSnapshot(API_PROPOSALS, API_VOTES.slice(1)).fetch)).rejects.toThrow(/expected 1 votes, got 0/);
		await expect(exportSnapshot(mockSnapshot(API_PROPOSALS, [...API_VOTES, apiVote(hex("c1"), hex("ee"), 400, 1)]).fetch)).rejects.toThrow(/unknown proposal/);
	});

	it("fails on a GraphQL error, an HTTP error or a record that does not validate", async () => {
		await expect(exportSnapshot(async () => Response.json({ errors: [{ message: "boom" }] }))).rejects.toThrow(/GraphQL error: boom/);
		await expect(exportSnapshot(async () => new Response("no", { status: 502 }))).rejects.toThrow(/HTTP 502/);
		await expect(exportSnapshot(mockSnapshot([apiProposal("not-an-id", 1, 0)], []).fetch)).rejects.toThrow();
	});
});

describe("data/snapshot.json", () => {
	it("holds the 16 proposals and 101 votes of superbenefit.eth", () => {
		const data = snapshotExport.parse(JSON.parse(committedText));
		expect(data.proposals).toHaveLength(16);
		expect(data.votes).toHaveLength(101);
		expect(data.proposals.reduce((sum, p) => sum + p.votes, 0)).toBe(101);
		expect(SNAPSHOT).toEqual(data);
	});

	it("is exactly what the script writes from those records (nothing edited by hand)", () => {
		const data = JSON.parse(committedText) as SnapshotExport;
		// Back to the API's shape (each vote's proposal as {id}) and in a different order, then through the script again.
		const proposals = [...data.proposals].reverse();
		const votes = [...data.votes].reverse().map((v) => ({ ...v, proposal: { id: v.proposal } }));
		expect(serializeExport(buildExport(proposals, votes, 16))).toBe(committedText);
	});
});

describe("legacy records", () => {
	const data = buildExport(API_PROPOSALS, API_VOTES, 3);

	it("slugs proposals 1-L … N-L in creation order with Snapshot ids, state, pages and scores", () => {
		const items = legacyProposals(data);
		expect(items.map((p) => p.slug)).toEqual(["1-L", "2-L", "3-L"]);
		expect(items[0]).toEqual({
			type: "proposal",
			id: `https://snapshot.org/#/superbenefit.eth?proposalId=${P1}`,
			name: "Proposal 100",
			contentURI: `https://snapshot.org/#/superbenefit.eth/proposal/${P1}`,
			status: "closed",
			calls: [],
			slug: "1-L",
			source: "snapshot",
			tally: { For: "10", Against: "0", Abstain: "2.5" },
			startDate: 100,
			endDate: 200,
			links: { snapshot: `https://snapshot.org/#/superbenefit.eth/proposal/${P1}` },
		});
	});

	it("takes the proposal type from a declaration line only", () => {
		const [first, , third] = JSON.parse(JSON.stringify(legacyProposals(data))) as Json[];
		expect(first).not.toHaveProperty("proposal-type");
		expect(first).not.toHaveProperty("proposalTypeSource");
		expect(third!["proposal-type"]).toBe("treasury/grant");
		expect(third!.proposalTypeSource).toBe("declared");
	});

	it("serves votes as activities with Snapshot vote ids and the choice's label", () => {
		const items = legacyActivities(data);
		expect(items).toHaveLength(4);
		expect(items[0]).toEqual({
			id: `https://snapshot.org/#/superbenefit.eth?voteId=${hex("b1")}`,
			type: "activity",
			proposal: { type: "proposal", id: `https://snapshot.org/#/superbenefit.eth?proposalId=${P1}`, slug: "1-L" },
			member: { id: `eip155:1:${VOTER_A}` },
			kind: "vote",
			option: "For",
			weight: "25000",
			current: true,
			time: 110,
		});
		expect(items[1]!.member.id).toBe("eip155:1:0x66Ab0BC088212195b0d9e9FEB12F3f93fF6f8fF1");
		expect(items.map((a) => a.option)).toEqual(["For", "Against", "Abstain", "Against"]);
		expect(choiceLabel(undefined, 2)).toBe("2");
		expect(choiceLabel(data.proposals[0], [1, 2])).toBe("[1,2]");
	});

	it("gives the description as escaped paragraphs, with no markup from the text", () => {
		const detail = legacyDetailOf("3-L", data)!;
		expect(detail.description).toBe("<p>Intro</p><p>Proposal type: treasury/grant</p><p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</p>");
		expect(legacyDescription("a\nb\r\n\r\n  \n\nc")).toBe("<p>a<br>b</p><p>c</p>");
		expect(legacyDescription(" \n ")).toBeUndefined();
		expect(detail.actions).toEqual([]);
		expect(detail.activities?.map((a) => a.id)).toEqual([`https://snapshot.org/#/superbenefit.eth?voteId=${hex("b4")}`]);
		expect(legacyDetailOf("4-L", data)).toBeNull();
		expect(legacyDetailOf("GCP-1", data)).toBeNull();
	});

	it("builds the Snapshot page URL on the space URL", () => {
		expect(snapshotPageUrl(P2)).toBe(`https://snapshot.org/#/superbenefit.eth/proposal/${P2}`);
	});
});

describe("legacy records on the API", () => {
	it("appends 1-L to 16-L to /api/v1/proposals in creation order", async () => {
		const outbound = vi.spyOn(globalThis, "fetch");
		const { response, body } = await getJson("/api/v1/proposals");
		expect(response.status).toBe(200);
		expect(proposalsResponse.safeParse(body).success).toBe(true);
		expect(complianceProblems("proposals", body)).toEqual([]);
		const items = body.proposals as Json[];
		const legacy = items.filter((p) => p.source === "snapshot");
		expect(items.slice(-16)).toEqual(legacy);
		expect(legacy.map((p) => p.slug)).toEqual(Array.from({ length: 16 }, (_, i) => `${i + 1}-L`));
		legacy.forEach((p, i) => {
			const source = SNAPSHOT.proposals[i]!;
			if (i > 0) expect(source.created).toBeGreaterThanOrEqual(SNAPSHOT.proposals[i - 1]!.created);
			expect(p.id).toBe(`https://snapshot.org/#/superbenefit.eth?proposalId=${source.id}`);
			expect(String(p.id)).toMatch(SNAPSHOT_PROPOSAL_ID_PATTERN);
			expect(p.status).toBe(source.state);
			expect(p.contentURI).toBe(`https://snapshot.org/#/superbenefit.eth/proposal/${source.id}`);
			expect(p.links).toEqual({ snapshot: p.contentURI });
			expect(p.calls).toEqual([]);
			for (const key of ["body", "evidence", "proposer", "description"]) expect(p).not.toHaveProperty(key);
		});
		expect(legacy[0]!.name).toBe(SNAPSHOT.proposals[0]!.title);
		expect(outbound).not.toHaveBeenCalled();
	});

	it("appends the 101 votes to /api/v1/activity with Snapshot vote ids", async () => {
		const outbound = vi.spyOn(globalThis, "fetch");
		const { body } = await getJson("/api/v1/activity");
		expect(activityLogResponse.safeParse(body).success).toBe(true);
		expect(complianceProblems("activity", body)).toEqual([]);
		const items = body.activities as Json[];
		const legacy = items.filter((a) => SNAPSHOT_VOTE_ID_PATTERN.test(String(a.id)));
		expect(legacy).toHaveLength(101);
		expect(items.slice(-101)).toEqual(legacy);
		legacy.forEach((a, i) => {
			const vote = SNAPSHOT.votes[i]!;
			expect(a.id).toBe(`https://snapshot.org/#/superbenefit.eth?voteId=${vote.id}`);
			expect((a.proposal as Json).id).toBe(`https://snapshot.org/#/superbenefit.eth?proposalId=${vote.proposal}`);
			expect(isChecksummedCaip10(String((a.member as Json).id))).toBe(true);
			expect(a.kind).toBe("vote");
			expect(a.time).toBe(vote.created);
			for (const key of ["block", "tx", "logIndex"]) expect(a).not.toHaveProperty(key);
		});
		expect(outbound).not.toHaveBeenCalled();
	});

	it("serves /api/v1/proposals/16-L with its votes, and the JSON 404 for 17-L", async () => {
		const outbound = vi.spyOn(globalThis, "fetch");
		const { response, body } = await getJson("/api/v1/proposals/16-L");
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(proposalDetailResponse.safeParse(body).success).toBe(true);
		expect(emptyFields(body)).toEqual([]);
		const source = SNAPSHOT.proposals[15]!;
		expect(body["@context"]).toBe(CONTEXT);
		expect(body.slug).toBe("16-L");
		expect(body.id).toBe(`https://snapshot.org/#/superbenefit.eth?proposalId=${source.id}`);
		expect(String(body.description)).toMatch(/^<p>/);
		expect(body.actions).toEqual([]);
		expect((body.activities as Json[]).length).toBe(source.votes);
		const list = (await getJson("/api/v1/proposals")).body.proposals as Json[];
		expect(body).toMatchObject(list.find((p) => p.slug === "16-L")!);

		const missing = await request("/api/v1/proposals/17-L");
		expect(missing.status).toBe(404);
		expect(missing.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(await missing.json()).toEqual({ error: { status: 404, code: "not_found", message: "Not found." } });
		expect(outbound).not.toHaveBeenCalled();
	});

	it("never lists a legacy proposal as untyped on /api/v1/status", async () => {
		// One untyped on-chain proposal, so the list is not empty by default.
		await env.DB.prepare("INSERT INTO proposals (plugin, proposal_id, slug, proposal_type, created_tx) VALUES (?, '9', 'SBP-9', NULL, ?)")
			.bind("0x59e266d8d2715773ec640dd7b1edac507929efd8", hex("ab"))
			.run();
		try {
			const untypedLegacy = legacyProposals().filter((p) => p["proposal-type"] === undefined);
			expect(untypedLegacy).toHaveLength(16);
			const { body } = await getJson("/api/v1/status");
			const status = body.status as { untyped_proposals: { slug: string; id: string }[] };
			expect(status.untyped_proposals.map((ref) => ref.slug)).toEqual(["SBP-9"]);
		} finally {
			await env.DB.prepare("DELETE FROM proposals WHERE slug = 'SBP-9'").run();
		}
	});

	it("keeps no legacy data in D1", async () => {
		await request("/api/v1/proposals/1-L");
		await request("/api/v1/proposals");
		await request("/api/v1/activity");
		const db = env.DB;
		const ids = [...SNAPSHOT.proposals.map((p) => p.id), ...SNAPSHOT.votes.map((v) => v.id)];
		const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'").all<{ name: string }>()).results;
		expect(tables.length).toBeGreaterThan(5);
		for (const { name } of tables) {
			const rows = (await db.prepare(`SELECT * FROM "${name}"`).all<Json>()).results;
			const text = JSON.stringify(rows);
			expect(text).not.toMatch(/snapshot\.org|"\d+-L"/);
			for (const id of ids) expect(text.includes(id), `${name} holds ${id}`).toBe(false);
		}
	});
});
