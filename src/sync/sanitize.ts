// Description sanitizing (docs/PLAN.md §4 Sync steps 3–4, §10 "Sanitizing").
//
// The Aragon app writes proposal descriptions as HTML. The raw verified
// metadata is kept in `metadata`; the rebuild (#10) runs it through
// sanitizeDescription() when it builds a proposal row, so only sanitized
// HTML reaches `proposals` and the API.
//
// The allow-list covers the rich-text editor's output: paragraphs, headings,
// emphasis, lists, quotes, code, rules and links. Anything else is dropped;
// for an unknown tag its text is kept, but script, style and similar
// elements are removed with their content. No attribute is kept except a
// link's href (http, https or mailto only) and title, so event handlers,
// inline styles and classes are all removed. Images are not allowed: they
// would load third-party content in the reader's browser.

import sanitizeHtml from "sanitize-html";

export const ALLOWED_TAGS: readonly string[] = [
	"p",
	"br",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"strong",
	"b",
	"em",
	"i",
	"u",
	"s",
	"del",
	"sub",
	"sup",
	"mark",
	"code",
	"pre",
	"blockquote",
	"ul",
	"ol",
	"li",
	"hr",
	"a",
];

export const ALLOWED_SCHEMES: readonly string[] = ["http", "https", "mailto"];

// Every link opens in a new tab without referrer or opener. The transform
// runs before the attribute filter and overwrites any rel or target the
// author wrote, so those two attributes only ever hold these values.
const LINK_ATTRIBUTES = { rel: "noopener noreferrer nofollow", target: "_blank" };

const OPTIONS: sanitizeHtml.IOptions = {
	allowedTags: [...ALLOWED_TAGS],
	allowedAttributes: { a: ["href", "title", "rel", "target"] },
	allowedSchemes: [...ALLOWED_SCHEMES],
	allowedSchemesAppliedToAttributes: ["href"],
	allowProtocolRelative: false,
	disallowedTagsMode: "discard",
	transformTags: { a: sanitizeHtml.simpleTransform("a", LINK_ATTRIBUTES) },
};

/** Turns a description's HTML into safe HTML using the tag allow-list. */
export function sanitizeDescription(html: string): string {
	return sanitizeHtml(html, OPTIONS);
}
