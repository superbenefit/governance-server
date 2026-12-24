// requestSiteBuilds() (docs/PLAN.md §4 Documents): asks a site to rebuild when
// what it was built from has changed: the governance site, and the site of each
// cell with its own governance repository. A load that changes a site's
// documents, or any change to the cells and their members, marks its build as
// pending; the mark is cleared once the site's Workers Builds deploy hook
// accepts the request, so a failed request is made again by the next run.
// Never throws; returns what it asked, and emits one log line when a build was
// due.

import { type FetchFn, boundedFetch, errorMessage } from "../sync/fetch";

const HOOK_TIMEOUT_MS = 10_000;

export interface BuildsOptions {
	fetch?: FetchFn;
	log?: (line: string) => void;
}

type BuildsEnv = Pick<Env, "DB" | "SITE_DEPLOY_HOOK" | "CELL_DEPLOY_HOOKS">;

/** POSTs a Workers Builds deploy hook. Returns whether it accepted the request. */
async function requestBuild(hook: string, doFetch: FetchFn): Promise<boolean> {
	try {
		await boundedFetch(hook, { method: "POST" }, { timeoutMs: HOOK_TIMEOUT_MS, maxBytes: 100_000, fetch: doFetch });
		return true;
	} catch {
		return false;
	}
}

/** Shown on /api/v1/status. The hook's URL is a secret, so the request's own error, which names the URL, is left out. */
const HOOK_ERROR = "the site's deploy hook did not accept the request; the next run asks again";

/** CELL_DEPLOY_HOOKS as a map of cell slug to URL. */
function cellHooks(value: string | undefined): Record<string, unknown> {
	if (value === undefined || value.trim() === "") return {};
	const parsed: unknown = JSON.parse(value);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
	return parsed as Record<string, unknown>;
}

export interface BuildsSummary {
	/** The sites that were asked to rebuild: "governance site", or a cell's slug. */
	requested: string[];
	/** The sites whose deploy hook did not accept the request. */
	failed: string[];
	error: string | null;
}

export async function requestSiteBuilds(env: BuildsEnv, options: BuildsOptions = {}): Promise<BuildsSummary> {
	const log = options.log ?? ((line: string) => console.log(line));
	const doFetch: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
	const db = env.DB;
	const requested: string[] = [];
	const failed: string[] = [];
	let error: string | null = null;
	try {
		const state = await db.prepare("SELECT site_build_pending FROM sync_state LIMIT 1").first<{ site_build_pending: number }>();
		if (state?.site_build_pending === 1) {
			if (await requestBuild(env.SITE_DEPLOY_HOOK, doFetch)) {
				await db.prepare("UPDATE sync_state SET site_build_pending = 0, documents_error = NULLIF(documents_error, ?1)").bind(HOOK_ERROR).run();
				requested.push("governance site");
			} else {
				await db.prepare("UPDATE sync_state SET documents_error = COALESCE(documents_error, ?1)").bind(HOOK_ERROR).run();
				failed.push("governance site");
			}
		}

		const { results: due } = await db.prepare("SELECT repo, cell FROM cell_repositories WHERE site_build_pending = 1 ORDER BY cell").all<{ repo: string; cell: string }>();
		if (due.length > 0) {
			let hooks: Record<string, unknown>;
			try {
				hooks = cellHooks(env.CELL_DEPLOY_HOOKS);
			} catch {
				throw new Error("CELL_DEPLOY_HOOKS is not a JSON object of cell slug to deploy hook URL");
			}
			for (const { repo, cell } of due) {
				const hook = hooks[cell];
				// A cell with no hook has no site to rebuild.
				if (typeof hook !== "string" || (await requestBuild(hook, doFetch))) {
					await db.prepare("UPDATE cell_repositories SET site_build_pending = 0, error = NULLIF(error, ?2) WHERE repo = ?1").bind(repo, HOOK_ERROR).run();
					if (typeof hook === "string") requested.push(cell);
				} else {
					await db.prepare("UPDATE cell_repositories SET error = COALESCE(error, ?2) WHERE repo = ?1").bind(repo, HOOK_ERROR).run();
					failed.push(cell);
				}
			}
		}
	} catch (caught) {
		error = errorMessage(caught);
	}
	if (requested.length > 0 || failed.length > 0 || error !== null) log(JSON.stringify({ event: "site_builds", requested, failed, error }));
	return { requested, failed, error };
}
