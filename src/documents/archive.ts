// Reads the governance repository's published documents out of a GitHub
// source archive (docs/PLAN.md §4 Documents). Pure: no I/O.
//
// GitHub's .tar.gz archives put every file under one top folder
// (`<repo>-<ref>/`) and record the commit SHA in the pax global header, which
// nanotar merges into each entry's `attrs.comment`. Paths longer than 100
// bytes keep their folders in the ustar `prefix` field, which nanotar does not
// read, so readArchive() reads it itself.

import { type ParsedTarFileItem, parseTar } from "nanotar";
import { parse as parseYaml } from "yaml";

/** One published document, as stored and served. */
export interface Document {
	/** Path in the repository, e.g. `policies/metagovernance/voting-policy.md`. */
	path: string;
	title: string;
	description?: string;
	/** The whole front matter. */
	frontmatter: Record<string, unknown>;
	/** The Markdown after the front matter. */
	body: string;
}

export interface DocumentSet {
	/** The commit the archive was made from. */
	commit: string;
	/** Sorted by path. */
	documents: Document[];
}

/** The governance repository's DAOIP-2 governance document, served by /api/v1/governance.md. */
export const GOVERNANCE_DOCUMENT_PATH = "GOVERNANCE.md";

export class DocumentError extends Error {
	override readonly name = "DocumentError";
}

/**
 * Whether a repository path is a published document: the home page, the
 * agreements, the policies, the proposal templates, the two root guides and
 * GOVERNANCE.md. `readme.md` files are maintainer notes and are not published.
 * GOVERNANCE.md is served at /api/v1/governance.md, not in /api/v1/documents.
 */
export function isPublished(path: string): boolean {
	if (!path.endsWith(".md") || /(^|\/)readme\.md$/i.test(path)) return false;
	return (
		path === "index.md" ||
		path === "CODE_OF_CONDUCT.md" ||
		path === "CONTRIBUTING.md" ||
		path === GOVERNANCE_DOCUMENT_PATH ||
		/^(agreements|policies)\/.+\.md$/.test(path) ||
		/^proposals\/templates\/[^/]+\.md$/.test(path)
	);
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Splits a Markdown file into its front matter and body. Throws DocumentError when the front matter is missing or has no title. */
export function parseDocument(path: string, text: string): Document {
	const source = text.replace(/^﻿/, "");
	const match = FRONTMATTER.exec(source);
	if (!match) throw new DocumentError(`${path}: no front matter`);
	let data: unknown;
	try {
		data = parseYaml(match[1] ?? "");
	} catch (error) {
		throw new DocumentError(`${path}: front matter is not valid YAML (${error instanceof Error ? error.message : String(error)})`);
	}
	if (data === null || typeof data !== "object" || Array.isArray(data)) throw new DocumentError(`${path}: front matter is not a mapping`);
	const frontmatter = data as Record<string, unknown>;
	const { title, description } = frontmatter;
	if (typeof title !== "string" || title.trim() === "") throw new DocumentError(`${path}: front matter has no title`);
	if (description !== undefined && typeof description !== "string") throw new DocumentError(`${path}: description is not text`);
	return {
		path,
		title,
		...(description?.trim() ? { description } : {}),
		frontmatter: JSON.parse(JSON.stringify(frontmatter)) as Record<string, unknown>,
		body: source.slice(match[0].length),
	};
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * The published documents in a GitHub .tar.gz archive. `ref` is what was
 * requested, used as the commit when it is a full SHA and the archive does
 * not record one. Throws DocumentError when the archive has no commit or no
 * documents, or a document is invalid.
 */
export async function readArchive(archive: Uint8Array, ref: string): Promise<DocumentSet> {
	let entries: ParsedTarFileItem[];
	let prefixes: string[];
	try {
		const tar = await gunzip(archive);
		entries = parseTar(tar);
		prefixes = ustarPrefixes(tar);
	} catch (error) {
		throw new DocumentError(`archive could not be read (${error instanceof Error ? error.message : String(error)})`);
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	let commit: string | undefined;
	const documents: Document[] = [];
	for (const [index, entry] of entries.entries()) {
		// Pax header fields are merged into attrs but are not in nanotar's type.
		const attrs = entry.attrs as { comment?: unknown; path?: unknown } | undefined;
		const recorded = attrs?.comment;
		if (commit === undefined && typeof recorded === "string" && SHA.test(recorded)) commit = recorded;
		if (entry.type !== "file" || !entry.data) continue;
		// A pax path is already the whole name; otherwise join the ustar prefix.
		const prefix = attrs?.path === undefined ? prefixes[index] : undefined;
		const name = prefix ? `${prefix}/${entry.name}` : entry.name;
		const path = name.split("/").slice(1).join("/");
		if (!isPublished(path)) continue;
		let text: string;
		try {
			text = decoder.decode(entry.data);
		} catch {
			throw new DocumentError(`${path}: not UTF-8 text`);
		}
		documents.push(parseDocument(path, text));
	}
	commit ??= SHA.test(ref) ? ref : undefined;
	if (commit === undefined) throw new DocumentError("archive records no commit");
	if (!documents.some((d) => d.path === "index.md")) throw new DocumentError("archive has no index.md");
	documents.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { commit, documents };
}

/** Decompresses a .tar.gz archive. */
async function gunzip(archive: Uint8Array): Promise<Uint8Array> {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(archive));
			controller.close();
		},
	}).pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Each entry's ustar `prefix` field ("" when it has none), in the order
 * parseTar() lists entries: every header but pax and GNU long-name headers.
 */
function ustarPrefixes(tar: Uint8Array): string[] {
	const text = new TextDecoder();
	const field = (at: number, length: number): string => {
		const bytes = tar.subarray(at, at + length);
		const end = bytes.indexOf(0);
		return text.decode(end === -1 ? bytes : bytes.subarray(0, end));
	};
	const prefixes: string[] = [];
	let offset = 0;
	while (offset < tar.byteLength - 512) {
		if (field(offset, 100) === "") break;
		const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
		const type = field(offset + 156, 1);
		if (!["x", "g", "L", "K", "N"].includes(type)) prefixes.push(field(offset + 257, 5) === "ustar" ? field(offset + 345, 155) : "");
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	return prefixes;
}
