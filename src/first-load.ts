// The first load (docs/PLAN.md §4 First load): fills the tables once, on
// demand, after a release that adds tables or sources. It runs the same code
// as the cron, and differs from it in five ways: a source that does not
// answer is tried again within minutes, not at the next cron tick; an Ethereum
// provider that limits requests is waited for; every ENS name that is due is
// looked up, not 20 a run; the sites are asked to rebuild only once every
// source has been read; and it ends with the row counts, or with an error that
// names what is missing.
//
// It is a Workflow, so only someone signed in to the Cloudflare account can
// start it, and the API stays read-only. Loading twice changes nothing.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { type LoadSummary, load } from "./cells/refresh";
import { requestSiteBuilds } from "./documents/builds";
import { ENS_ALL_DUE } from "./sync/ens";
import { type SyncSummary, sync } from "./sync/sync";

const COUNTS = `SELECT (SELECT count(*) FROM members) AS members, (SELECT count(*) FROM proposals) AS proposals,
	(SELECT count(*) FROM documents) AS documents, (SELECT count(*) FROM cells) AS cells, (SELECT count(*) FROM cell_accounts) AS cell_accounts,
	(SELECT count(*) FROM cell_members) AS cell_members, (SELECT count(*) FROM cell_documents) AS cell_documents, (SELECT count(*) FROM names) AS names`;

/** Everything a run could not read. Empty when the load is complete. */
export function missing(chain: SyncSummary, { documents, repositories, cells }: LoadSummary): string[] {
	const problems: string[] = [];
	if (chain.error !== null) problems.push(`Ethereum sync: ${chain.error}`);
	else if (chain.outcome === "partial") problems.push(`Ethereum sync: ${chain.behind} blocks left to read`);
	if (chain.metadata_pending > 0) problems.push(`IPFS: ${chain.metadata_pending} files not fetched`);
	if (documents?.error) problems.push(`documents: ${documents.error}`);
	problems.push(...repositories.errors.map((error) => `cell repository ${error}`));
	if (cells.error !== null) problems.push(`cells: ${cells.error}`);
	problems.push(...cells.errors.map((error) => `cell account ${error}`));
	// load() looks up the names sync() did not get, so its result is the last word.
	if (cells.names_failed !== null) problems.push(`ENS name of ${cells.names_failed}`);
	return problems;
}

export class FirstLoad extends WorkflowEntrypoint<Env> {
	async run(_event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
		// A step that throws is run again, by default 5 times over about 5
		// minutes. What a try did read is stored, so the next one adds to it.
		const loaded = await step.do("load every source", { timeout: "30 minutes" }, async () => {
			// One sync() stops after 5 minutes, 100 log chunks or a provider's
			// error, and the next goes on from there. From an empty database the
			// chain's history takes several, so run it for as long as it gets
			// further.
			let chain: SyncSummary;
			do chain = await sync(this.env, { nameLimit: ENS_ALL_DUE, waitOutRateLimits: true });
			while (chain.outcome !== "synced" && chain.cursor !== chain.cursor_before);
			const sources = await load(this.env, { nameLimit: ENS_ALL_DUE });
			const problems = missing(chain, sources);
			if (problems.length > 0) throw new Error(problems.join("\n"));
			return {
				block: chain.pin,
				refused_cell_files: [...(sources.documents?.cell_errors ?? []), ...sources.repositories.cell_errors],
				rows: await this.env.DB.prepare(COUNTS).first<Record<string, number>>(),
			};
		});

		// A purge reaches only the cache of the entrypoint that asks for it, and
		// the API is another one, so its cached answers have to reach their
		// max-age before a site is built from them.
		await step.sleep("let the API's cached answers expire", "1 minute");

		const sites = await step.do("ask the sites to rebuild", async () => {
			const { requested, failed, error } = await requestSiteBuilds(this.env);
			if (error !== null) throw new Error(error);
			if (failed.length > 0) throw new Error(`the deploy hook did not accept the request: ${failed.join(", ")}`);
			return requested;
		});
		return { ...loaded, sites_rebuilding: sites };
	}
}
