// Reliability Fix 01 — `web.research` must return what it actually read.
//
// The tool's two halves are different facts and these tests keep them apart:
// `results` is a search engine's list, `pages` is text JARVIS retrieved from
// those addresses. A failed page read must never look like evidence, and a
// successful one must carry the URL it came from.
import { describe, expect, it, vi } from "vitest";
import {
  WebResearchTool,
  type PageReadPort,
  type ResearchPage,
  type SearchProvider,
  type WebResearchPage,
  type WebResearchRetrieval,
} from "../src/tools/web-research.js";

function result(title: string, url: string, snippet = `${title} snippet`) {
  return { title, url, snippet };
}

function providerWith(results = [result("Example", "https://example.com/about")]): SearchProvider {
  return { search: vi.fn().mockResolvedValue(results) };
}

function page(overrides: Partial<ResearchPage> = {}): ResearchPage {
  return {
    requestedUrl: "https://example.com/about",
    finalUrl: "https://example.com/about",
    httpStatus: 200,
    contentType: "text/html",
    html: "<html><head><title>About Example</title></head><body><h1>About</h1><p>Example was founded in 1999.</p><script>stealEverything()</script></body></html>",
    fetchedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  };
}

function pageReader(reader: (url: string) => Promise<ResearchPage>): PageReadPort {
  return { fetch: vi.fn((url: unknown) => reader(String(url))) };
}

type Data = {
  query: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  resultCount: number;
  pages: WebResearchPage[];
  pageCount: number;
  unread: Array<{ url: string; reason: string }>;
  retrieval: WebResearchRetrieval;
};

const dataOf = (result: Awaited<ReturnType<WebResearchTool["execute"]>>): Data => result.data as Data;

describe("web.research — page content", () => {
  it("returns readable text, the page title and the final source URL", async () => {
    const reader = pageReader(async () =>
      page({ finalUrl: "https://www.example.com/about-us" })
    );
    const tool = new WebResearchTool(providerWith(), undefined, { pageReader: reader });

    const result = await tool.execute({ query: "example official site" }, { userId: "u1" });
    const data = dataOf(result);

    expect(result.success).toBe(true);
    expect(data.results).toHaveLength(1);
    expect(data.pages).toHaveLength(1);
    expect(data.pageCount).toBe(1);
    expect(data.pages[0]).toMatchObject({
      sourceUrl: "https://www.example.com/about-us",
      requestedUrl: "https://example.com/about",
      title: "About Example",
      httpStatus: 200,
    });
    expect(data.pages[0]!.content).toContain("Example was founded in 1999.");
    expect(data.pages[0]!.content).not.toContain("stealEverything");
    expect(data.retrieval).toMatchObject({
      searched: true,
      status: "complete",
      pagesRead: 1,
      pagesAttempted: 1,
      evidenceRetrieved: true,
    });
    expect(data.retrieval.note).toContain("cite pages[].sourceUrl");
    expect(result.metadata?.treatedAsUntrustedData).toBe(true);
  });

  it("reads no more pages than it was asked to", async () => {
    const reader = pageReader(async (url) => page({ requestedUrl: url, finalUrl: url }));
    const tool = new WebResearchTool(
      providerWith([
        result("One", "https://one.example/"),
        result("Two", "https://two.example/"),
        result("Three", "https://three.example/"),
      ]),
      undefined,
      { pageReader: reader, maxPages: 3 }
    );

    const data = dataOf(
      await tool.execute({ query: "test", maxPages: 1 }, { userId: "u1" })
    );

    expect(data.pages).toHaveLength(1);
    expect(reader.fetch).toHaveBeenCalledTimes(1);
    expect(data.retrieval).toMatchObject({ status: "complete", pagesAttempted: 1 });
  });

  it("keeps a page that was read when another could not be, and says which was not", async () => {
    const reader = pageReader(async (url) => {
      if (url.includes("broken")) throw new Error("The page could not be reached.");
      return page({ requestedUrl: url, finalUrl: url });
    });
    const tool = new WebResearchTool(
      providerWith([result("Good", "https://good.example/"), result("Broken", "https://broken.example/")]),
      undefined,
      { pageReader: reader }
    );

    const data = dataOf(await tool.execute({ query: "test" }, { userId: "u1" }));

    expect(data.pages).toHaveLength(1);
    expect(data.pages[0]!.sourceUrl).toBe("https://good.example/");
    expect(data.unread).toEqual([
      { url: "https://broken.example/", reason: "The page could not be reached." },
    ]);
    expect(data.retrieval).toMatchObject({ status: "partial", pagesRead: 1, pagesAttempted: 2 });
    expect(data.retrieval.note).toContain("were not read");
  });

  it("never presents a search with no readable page as completed research", async () => {
    const reader = pageReader(async () => {
      throw new Error("That site's address could not be found.");
    });
    const tool = new WebResearchTool(providerWith(), undefined, { pageReader: reader });

    const result = await tool.execute({ query: "test" }, { userId: "u1" });
    const data = dataOf(result);

    // The search DID succeed, so the tool does not fail — but it must not
    // pretend content was retrieved either.
    expect(result.success).toBe(true);
    expect(data.pages).toEqual([]);
    expect(data.unread).toEqual([
      { url: "https://example.com/about", reason: "That site's address could not be found." },
    ]);
    expect(data.retrieval).toMatchObject({
      status: "none",
      pagesRead: 0,
      evidenceRetrieved: false,
    });
    expect(data.retrieval.note).toContain("Do not claim the research was completed");
    expect(result.metadata?.evidenceRetrieved).toBe(false);
  });

  it("says so when no page reader is configured, rather than implying content was read", async () => {
    const tool = new WebResearchTool(providerWith());

    const data = dataOf(await tool.execute({ query: "test" }, { userId: "u1" }));

    expect(data.pages).toEqual([]);
    expect(data.retrieval.status).toBe("none");
    expect(data.retrieval.evidenceRetrieved).toBe(false);
    expect(data.retrieval.note).toContain("No page reader is configured");
  });

  it("does not read when page reading was not requested", async () => {
    const reader = pageReader(async () => page());
    const tool = new WebResearchTool(providerWith(), undefined, { pageReader: reader });

    const data = dataOf(
      await tool.execute({ query: "test", readPages: false }, { userId: "u1" })
    );

    expect(reader.fetch).not.toHaveBeenCalled();
    expect(data.retrieval.evidenceRetrieved).toBe(false);
    expect(data.retrieval.note).toContain("Page reading was not requested");
  });

  it("does not read an address that is not http(s)", async () => {
    const reader = pageReader(async () => page());
    const tool = new WebResearchTool(
      providerWith([result("Odd", "javascript:alert(1)")]),
      undefined,
      { pageReader: reader }
    );

    const data = dataOf(await tool.execute({ query: "test" }, { userId: "u1" }));

    expect(reader.fetch).not.toHaveBeenCalled();
    expect(data.unread).toEqual([
      { url: "javascript:alert(1)", reason: "That is not a web address JARVIS can open." },
    ]);
    expect(data.retrieval.status).toBe("none");
  });

  it("says the search found nothing, and reads nothing", async () => {
    const reader = pageReader(async () => page());
    const tool = new WebResearchTool(providerWith([]), undefined, { pageReader: reader });

    const data = dataOf(await tool.execute({ query: "test" }, { userId: "u1" }));

    expect(reader.fetch).not.toHaveBeenCalled();
    expect(data.resultCount).toBe(0);
    expect(data.retrieval.note).toBe("The search returned no results, so nothing was retrieved.");
  });

  it("fails honestly when the search itself could not be made", async () => {
    const provider: SearchProvider = {
      search: vi.fn().mockRejectedValue(new Error("The search engine refused the request (HTTP 503).")),
    };
    const tool = new WebResearchTool(provider, undefined, { pageReader: pageReader(async () => page()) });

    const result = await tool.execute({ query: "test" }, { userId: "u1" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 503");
  });
});
