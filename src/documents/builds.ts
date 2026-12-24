// requestSiteBuilds() (docs/PLAN.md §4 Documents): asks a site to rebuild when
// what it was built from has changed. A load that changes a site's documents
// marks its build as pending; the mark is cleared once the site's Workers
// Builds deploy hook accepts the request, so a failed request is made again by
// the next run. Never throws; emits one log line when a build was due.

import { type FetchFn, boundedFetch, errorMessage } from "../sync/fetch";

const HOOK_TIMEOUT_MS = 10_000;

export interface BuildsOptions {
	fetch?: FetchFn;
	log?: (line: string) => void;
}

/** POSTs a Workers Builds deploy hook. */
async function requestBuild(hook: string, doFetch: FetchFn): Promise<void> {
	await boundedFetch(hook, { method: "POST" }, { timeoutMs: HOOK_TIMEOUT_MS, maxBytes: 100_000, fetch: doFetch });
}

export async function requestSiteBuilds(env: Pick<Env, "DB" | "SITE_DEPLOY_HOOK">, options: BuildsOptions = {}): Promise<void> {
	const log = options.log ?? ((line: string) => console.log(line));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const requested: string[] = [];
	const failed: string[] = [];
	let error: string | null = null;
	try {
		const state = await db.prepare("SELECT site_build_pending FROM sync_state LIMIT 1").first<{ site_build_pending: number }>();
		if (state?.site_build_pending === 1) {
			try {
				await requestBuild(env.SITE_DEPLOY_HOOK, doFetch);
				await db.prepare("UPDATE sync_state SET site_build_pending = 0").run();
				requested.push("governance site");
			} catch {
				failed.push("governance site");
				await db.prepare("UPDATE sync_state SET documents_error = COALESCE(documents_error, ?1)").bind(HOOK_ERROR).run();
			}
		}
	} catch (caught) {
		error = errorMessage(caught);
	}
	if (requested.length > 0 || failed.length > 0 || error !== null) log(JSON.stringify({ event: "site_builds", requested, failed, error }));
}

/** Shown on /api/v1/status. The hook's URL is a secret, so its own error, which names the URL, is left out. */
const HOOK_ERROR = "the site's deploy hook did not accept the request; the next run asks again";
