// Reliability Fix 01 — the HTML-to-readable-text extractor that `web.research`
// uses for page content.
//
// It is the audit's tokenizer, so the same properties that make `extractPageFacts`
// safe hold here: malformed markup never throws, script and style bodies never
// become prose, and the output is bounded. These tests pin the parts a model's
// evidence depends on: the title, the visible text, and the ceiling.
import { describe, expect, it } from "vitest";
import { extractReadableContent } from "../src/seo-audit.js";

describe("extractReadableContent", () => {
  it("returns the title and the visible prose", () => {
    const page = extractReadableContent(
      "<html><head><title>About Example</title></head><body><h1>About</h1><p>Example was founded in 1999.</p></body></html>"
    );

    expect(page.title).toBe("About Example");
    expect(page.text).toContain("About");
    expect(page.text).toContain("Example was founded in 1999.");
    expect(page.truncated).toBe(false);
  });

  it("does not turn script, style, noscript or head content into evidence", () => {
    const page = extractReadableContent(
      [
        "<html><head><title>T</title><style>.x{color:red}</style><script>stealEverything()</script></head>",
        "<body><noscript>enable JavaScript</noscript><p>Real sentence.</p><script>alsoNotText()</script></body></html>",
      ].join("")
    );

    expect(page.text).toContain("Real sentence.");
    expect(page.text).not.toContain("stealEverything");
    expect(page.text).not.toContain("alsoNotText");
    expect(page.text).not.toContain("enable JavaScript");
    expect(page.text).not.toContain("color:red");
  });

  it("decodes entities and collapses whitespace", () => {
    const page = extractReadableContent(
      "<body><p>Tom &amp; Jerry&nbsp;say\n\n   hello&#33;</p></body>"
    );

    expect(page.text).toBe("Tom & Jerry say hello!");
  });

  it("separates block elements so two sentences do not run together", () => {
    const page = extractReadableContent("<body><p>First.</p><p>Second.</p></body>");

    expect(page.text).toBe(["First.", "Second."].join("\n"));
  });

  it("is bounded and says when it was cut", () => {
    const page = extractReadableContent(`<body><p>${"word ".repeat(10_000)}</p></body>`, 300);

    expect(page.truncated).toBe(true);
    expect(page.text.length).toBeLessThanOrEqual(300);
  });

  it("never throws on malformed or absent HTML", () => {
    expect(() => extractReadableContent(undefined as unknown as string)).not.toThrow();
    expect(extractReadableContent(undefined as unknown as string)).toEqual({
      title: null,
      text: "",
      truncated: false,
    });
    expect(() => extractReadableContent("<p>unclosed <b>tags <div>everywhere")).not.toThrow();
  });
});
