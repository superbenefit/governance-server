// POST /api/v1/hooks/github: the governance repository's webhook (docs/PLAN.md
// §4 Documents). The only route that is not a read: it is handled in the
// entry point, before the API app and its GET/HEAD rule.
//
// GitHub signs each delivery with the shared secret (X-Hub-Signature-256,
// HMAC-SHA256 of the raw body). A valid `push` to the repository's main
// branch loads that commit's documents; a `ping`, sent when the webhook is
// created, loads main. The load runs after the response (ctx.waitUntil), so
// GitHub gets its answer at once. Everything else is acknowledged and ignored.

import { ingestDocuments } from "./ingest";

export const WEBHOOK_PATH = "/api/v1/hooks/github";

const MAX_BODY_BYTES = 1_000_000;

function reply(status: number, message?: string): Response {
	const headers = { "Cache-Control": "no-store" };
	return message === undefined ? new Response(null, { status, headers }) : Response.json({ message }, { status, headers });
}

/** Whether `signature` (`sha256=<hex>`) is the HMAC-SHA256 of `body` with `secret`. Constant-time through crypto.subtle.verify. */
export async function verifySignature(secret: string, body: Uint8Array, signature: string | null): Promise<boolean> {
	const match = /^sha256=([0-9a-f]{64})$/i.exec(signature ?? "");
	if (!match?.[1] || secret === "") return false;
	const mac = new Uint8Array(match[1].match(/../g)?.map((byte) => Number.parseInt(byte, 16)) ?? []);
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
	return crypto.subtle.verify("HMAC", key, mac, body);
}

interface PushPayload {
	ref?: string;
	after?: string;
	deleted?: boolean;
	repository?: { full_name?: string };
}

export async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") return reply(405, "Only POST is allowed.");
	const declared = Number(request.headers.get("content-length") ?? 0);
	if (declared > MAX_BODY_BYTES) return reply(413, "The payload is too large.");
	const body = new Uint8Array(await request.arrayBuffer());
	if (body.byteLength > MAX_BODY_BYTES) return reply(413, "The payload is too large.");
	if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256")))) {
		return reply(401, "The signature does not match.");
	}

	let payload: PushPayload;
	try {
		payload = JSON.parse(new TextDecoder().decode(body)) as PushPayload;
	} catch {
		return reply(400, "The payload is not JSON.");
	}
	if (payload.repository?.full_name?.toLowerCase() !== env.GOVERNANCE_REPO.toLowerCase()) return reply(204);

	const purge = (tags: string[]) => ctx.cache?.purge({ tags }) ?? Promise.resolve();
	const event = request.headers.get("x-github-event");
	if (event === "ping") {
		ctx.waitUntil(ingestDocuments(env, { ref: "main", purge }));
		return reply(202);
	}
	if (event === "push" && payload.ref === "refs/heads/main" && !payload.deleted && /^[0-9a-f]{40}$/.test(payload.after ?? "")) {
		ctx.waitUntil(ingestDocuments(env, { ref: payload.after, purge }));
		return reply(202);
	}
	return reply(204);
}
