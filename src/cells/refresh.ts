// refresh() (docs/PLAN.md §4): what a push to the governance repository and
// each cron tick do after the chain sync, in order: load the repository's
// documents and cell files, read the cells' accounts from Ethereum, then ask
// the site to rebuild if either changed what it shows. No step throws, and
// each records its own failures.

import { requestSiteBuilds } from "../documents/builds";
import { type IngestOptions, ingestDocuments } from "../documents/ingest";
import { syncCells } from "./sync";

export async function refresh(env: Env, options: IngestOptions = {}): Promise<void> {
	await ingestDocuments(env, options);
	await syncCells(env, options);
	await requestSiteBuilds(env, options);
}
