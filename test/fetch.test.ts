import { describe, expect, it } from "vitest";
import { BoundedFetchError, boundedFetch, boundedFetchText } from "../src/sync/fetch";

const URL_ = "https://example.test/x";

/** A body that streams `chunk` forever and counts how many chunks were pulled. */
function endlessBody(chunk: Uint8Array) {
	const state = { pulls: 0, cancelled: false };
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			state.pulls++;
			controller.enqueue(chunk);
		},
		cancel() {
			state.cancelled = true;
		},
	});
	return { stream, state };
}

/** A fetch that resolves only when its signal aborts. */
const hangingFetch = (_url: string, init?: RequestInit) =>
	new Promise<Response>((_, reject) => {
		init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
	});

async function failure(promise: Promise<unknown>): Promise<BoundedFetchError> {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(BoundedFetchError);
	return error as BoundedFetchError;
}

describe("boundedFetch", () => {
	it("returns the body of a response within the limits", async () => {
		const text = await boundedFetchText(URL_, {}, {
			timeoutMs: 1_000,
			maxBytes: 100,
			fetch: async () => new Response("hello"),
		});
		expect(text).toBe("hello");
	});

	it("aborts a request that exceeds the timeout", async () => {
		let signal: AbortSignal | undefined;
		const error = await failure(
			boundedFetch(URL_, {}, {
				timeoutMs: 20,
				maxBytes: 100,
				fetch: (url, init) => {
					signal = init?.signal ?? undefined;
					return hangingFetch(url, init);
				},
			}),
		);
		expect(error.kind).toBe("timeout");
		expect(signal?.aborted).toBe(true);
	});

	it("aborts a body that stalls past the timeout", async () => {
		let cancelled = false;
		const stalled = new ReadableStream<Uint8Array>({
			pull: () => new Promise(() => {}),
			cancel() {
				cancelled = true;
			},
		});
		const error = await failure(
			boundedFetch(URL_, {}, { timeoutMs: 20, maxBytes: 100, fetch: async () => new Response(stalled) }),
		);
		expect(error.kind).toBe("timeout");
		expect(cancelled).toBe(true);
	});

	it("rejects a declared Content-Length over the cap without reading the body", async () => {
		const { stream, state } = endlessBody(new Uint8Array(10));
		const error = await failure(
			boundedFetch(URL_, {}, {
				timeoutMs: 1_000,
				maxBytes: 100,
				fetch: async () => new Response(stream, { headers: { "content-length": "101" } }),
			}),
		);
		expect(error.kind).toBe("too_large");
		expect(state.cancelled).toBe(true);
	});

	it("aborts a streamed body once it passes the cap", async () => {
		const { stream, state } = endlessBody(new Uint8Array(10));
		const error = await failure(
			boundedFetch(URL_, {}, { timeoutMs: 1_000, maxBytes: 100, fetch: async () => new Response(stream) }),
		);
		expect(error.kind).toBe("too_large");
		expect(state.cancelled).toBe(true);
		// 11 chunks of 10 bytes pass the 100-byte cap; reading stops there.
		expect(state.pulls).toBeLessThanOrEqual(13);
	});

	it("reports a non-2xx status as an http error", async () => {
		const error = await failure(
			boundedFetch(URL_, {}, {
				timeoutMs: 1_000,
				maxBytes: 100,
				fetch: async () => new Response("rate limited", { status: 429 }),
			}),
		);
		expect(error.kind).toBe("http");
		expect(error.status).toBe(429);
	});

	it("reports a transport error as a network error", async () => {
		const error = await failure(
			boundedFetch(URL_, {}, {
				timeoutMs: 1_000,
				maxBytes: 100,
				fetch: async () => {
					throw new TypeError("connection refused");
				},
			}),
		);
		expect(error.kind).toBe("network");
	});
});
