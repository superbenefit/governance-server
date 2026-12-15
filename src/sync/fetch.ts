// Bounded fetch (docs/PLAN.md §4 Providers): every outbound call has a
// timeout and a response size cap. Shared by the RPC client, the IPFS
// metadata fetcher and ENS resolution.
//
// The timeout covers the whole exchange, headers and body. The size cap is
// checked against Content-Length before reading, then enforced while the body
// streams in, so an oversized response is cancelled without being buffered
// in full or parsed.

export type FetchFailure = "timeout" | "too_large" | "http" | "network";

export class BoundedFetchError extends Error {
	override readonly name = "BoundedFetchError";

	constructor(
		readonly kind: FetchFailure,
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface BoundedFetchOptions {
	/** Milliseconds for the whole request, body included. */
	timeoutMs: number;
	/** Largest body accepted, in bytes. */
	maxBytes: number;
	/** Injected in tests; defaults to the global fetch. */
	fetch?: FetchFn;
}

export interface BoundedResponse {
	status: number;
	headers: Headers;
	body: Uint8Array;
}

const globalFetch: FetchFn = (input, init) => fetch(input, init);

/**
 * Fetches `url` and returns its body, or throws a BoundedFetchError:
 * `timeout` when the exchange exceeds `timeoutMs`, `too_large` when the body
 * exceeds `maxBytes`, `http` for a non-2xx status, `network` otherwise.
 */
export async function boundedFetch(
	url: string,
	init: RequestInit,
	options: BoundedFetchOptions,
): Promise<BoundedResponse> {
	const { timeoutMs, maxBytes } = options;
	const doFetch = options.fetch ?? globalFetch;
	const controller = new AbortController();
	const timeoutError = new BoundedFetchError("timeout", `${url}: no complete response within ${timeoutMs} ms`);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort(timeoutError);
			reject(timeoutError);
		}, timeoutMs);
	});
	// Always raced while pending; this only stops an unhandled-rejection report.
	timedOut.catch(() => {});

	try {
		const response = await Promise.race([
			doFetch(url, { ...init, signal: controller.signal }).catch((error: unknown) => {
				if (controller.signal.aborted) throw timeoutError;
				throw new BoundedFetchError("network", `${url}: ${errorMessage(error)}`);
			}),
			timedOut,
		]);

		if (!response.ok) {
			cancel(response.body);
			throw new BoundedFetchError("http", `${url}: HTTP ${response.status}`, response.status);
		}

		const declared = response.headers.get("content-length");
		if (declared !== null && Number(declared) > maxBytes) {
			cancel(response.body);
			throw tooLarge(url, maxBytes);
		}

		const body = await Promise.race([readCapped(url, response.body, maxBytes, controller.signal), timedOut]);
		return { status: response.status, headers: response.headers, body };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** boundedFetch, decoded as UTF-8 text. */
export async function boundedFetchText(
	url: string,
	init: RequestInit,
	options: BoundedFetchOptions,
): Promise<string> {
	const { body } = await boundedFetch(url, init, options);
	return new TextDecoder().decode(body);
}

async function readCapped(
	url: string,
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (stream === null) return new Uint8Array(0);
	const reader = stream.getReader();
	const onAbort = () => void reader.cancel().catch(() => {});
	signal.addEventListener("abort", onAbort, { once: true });

	try {
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				void reader.cancel().catch(() => {});
				throw tooLarge(url, maxBytes);
			}
			chunks.push(value);
		}
		const body = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return body;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function cancel(stream: ReadableStream | null): void {
	if (stream !== null) void stream.cancel().catch(() => {});
}

function tooLarge(url: string, maxBytes: number): BoundedFetchError {
	return new BoundedFetchError("too_large", `${url}: response larger than ${maxBytes} bytes`);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
