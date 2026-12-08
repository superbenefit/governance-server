// Writes openapi.json, the OpenAPI document of the API (docs/PLAN.md §6,
// Serving). Run with `npm run openapi` and commit the result; CI runs it
// again and fails when the committed file differs.
//
// The document comes from the route schemas themselves: the Worker's app is
// bundled for Node with esbuild, loaded, and asked for its document, which is
// written with the same serialization the Worker serves.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = join(root, "openapi.json");

const entry = `
import { app } from "./src/index.ts";
import { openapiDocument, serializeOpenapi } from "./src/api/openapi.ts";
export const text = serializeOpenapi(openapiDocument(app));
`;

const bundle = await build({
	stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "openapi-entry.ts" },
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	write: false,
	logLevel: "error",
});

const dir = await mkdtemp(join(tmpdir(), "openapi-"));
try {
	const file = join(dir, "openapi.cjs");
	await writeFile(file, bundle.outputFiles[0].contents);
	const { text } = createRequire(import.meta.url)(file);
	await writeFile(output, text);
	console.log(`wrote ${output}`);
} finally {
	await rm(dir, { recursive: true, force: true });
}
