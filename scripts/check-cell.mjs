// Checks cell files before they are merged (docs/PLAN.md §4 Cells). Prints one
// JSON result and exits with 1 when something is wrong.
//
//   npm run -s check-cell -- <file>...          cell files, e.g. ../governance/cells/aifs.md
//   npm run -s check-cell -- --repo <owner/name> <file>...
//                                               files of a cell's own repository
//   npm run -s check-cell -- <0x address>       whether an account is a Safe, and its owners
//
// The checking is src/cells/check.ts, bundled for Node with esbuild like
// scripts/openapi.mjs, so it is the code the server runs. RPC_URLS,
// GOVERNANCE_REPO and PUBLIC_URL come from wrangler.jsonc.

import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { getPlatformProxy } from "wrangler";

const root = fileURLToPath(new URL("..", import.meta.url));
/** npm runs scripts from the package's folder; paths are relative to where the command was typed. */
const typedIn = process.env.INIT_CWD ?? process.cwd();

const { values, positionals } = parseArgs({ options: { repo: { type: "string" } }, allowPositionals: true });
if (positionals.length === 0) {
	console.error("Usage: npm run -s check-cell -- [--repo <owner/name>] <cells/slug.md>... | <0x address>");
	process.exit(2);
}

async function loadCheck() {
	const bundle = await build({
		stdin: { contents: 'export * from "./src/cells/check.ts";', resolveDir: root, loader: "ts", sourcefile: "check-cell-entry.ts" },
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node22",
		write: false,
		logLevel: "error",
	});
	const dir = await mkdtemp(join(tmpdir(), "check-cell-"));
	try {
		const file = join(dir, "check-cell.cjs");
		await writeFile(file, bundle.outputFiles[0].contents);
		return createRequire(import.meta.url)(file);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Every file of the cells/ folders the given files are in, with the given ones marked. */
async function readFiles(paths) {
	const given = new Set(paths.map((path) => resolve(typedIn, path)));
	const folders = new Set([...given].map((path) => dirname(path)));
	if (folders.size > 1) throw new Error("the files must be in one cells/ folder");
	const [folder] = folders;
	const names = new Set([...(await readdir(folder)).filter((name) => name.endsWith(".md")), ...[...given].map((path) => basename(path))]);
	return Promise.all([...names].map(async (name) => ({ path: `cells/${name}`, text: await readFile(join(folder, name), "utf8"), check: given.has(join(folder, name)) })));
}

// Only the vars are needed, so Wrangler's notes about secrets stay out of the result.
process.env.WRANGLER_LOG = "none";
const { env, dispose } = await getPlatformProxy({ configPath: join(root, "wrangler.jsonc"), persist: false });
let result;
try {
	const { checkAccount, checkCells } = await loadCheck();
	const [first] = positionals;
	result = /^0x[0-9a-fA-F]{40}$/.test(first) ? { ok: true, ...(await checkAccount(first, env)) } : await checkCells(await readFiles(positionals), env, { repo: values.repo ?? env.GOVERNANCE_REPO });
} catch (error) {
	result = { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
} finally {
	await dispose();
}
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.ok ? 0 : 1;
