import { describe, expect, it } from "vitest";
import { sanitizeDescription } from "../src/sync/sanitize";

describe("sanitizeDescription", () => {
	it("removes script elements with their content", () => {
		expect(sanitizeDescription("<p>Hi</p><script>alert(1)</script><p>there</p>")).toBe("<p>Hi</p><p>there</p>");
		expect(sanitizeDescription("<SCRIPT src=x></SCRIPT>ok")).toBe("ok");
	});

	it("removes onclick and other attributes", () => {
		expect(sanitizeDescription('<p onclick="steal()" class="x" style="color:red">text</p>')).toBe("<p>text</p>");
		expect(sanitizeDescription('<a href="https://superbenefit.org" onclick="x()">site</a>')).toBe(
			'<a href="https://superbenefit.org" rel="noopener noreferrer nofollow" target="_blank">site</a>',
		);
	});

	it("keeps allowed tags", () => {
		const html =
			"<h2>Title</h2><p>Some <strong>bold</strong>, <em>italic</em> and <code>code</code>.</p><ul><li>one</li></ul><ol><li>two</li></ol><blockquote>q</blockquote><pre>x</pre><hr />";
		expect(sanitizeDescription(html)).toBe(html);
	});

	it("keeps the real description unchanged", () => {
		const real =
			"<p>Proposal to remove rathermercurial's secondary signer (signer.agoraea.eth) from the General Circle multisig, to be replaced with their primary signer (rathermercurial.eth)</p>";
		expect(sanitizeDescription(real)).toBe(real);
	});

	it("escapes text so it cannot open a tag", () => {
		expect(sanitizeDescription("<p>1 &lt; 2 &amp; &lt;script&gt;</p>")).toBe("<p>1 &lt; 2 &amp; &lt;script&gt;</p>");
	});

	it("drops unsafe link schemes, images, iframes and styles", () => {
		expect(sanitizeDescription('<a href="javascript:alert(1)">x</a>')).toBe('<a rel="noopener noreferrer nofollow" target="_blank">x</a>');
		expect(sanitizeDescription('<img src="https://tracker.test/x.png" onerror="x()">')).toBe("");
		expect(sanitizeDescription('<iframe src="https://evil.test"></iframe><style>p{}</style>text')).toBe("text");
		expect(sanitizeDescription("<div><span>kept text</span></div>")).toBe("kept text");
	});
});
