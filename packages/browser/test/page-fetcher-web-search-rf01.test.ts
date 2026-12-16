// Reliability Fix 01 — public web search over a results page.
//
// NOTHING HERE TOUCHES THE NETWORK. The search provider is handed a stand-in
// for `PublicPageFetcher`, which is also what production hands it. The tests
// pin the parser against real Yahoo markup shapes (a direct link and a wrapped
// redirect), the unwrapping that keeps a citation pointing at the real source,
// and the difference between "found nothing" and "could not read the page".
import { describe, expect, it, vi } from "vitest";
import type { FetchedPage } from "../src/page-fetcher.js";
import { PageFetchError } from "../src/page-fetcher.js";
import {
  createDuckDuckGoSearchProvider,
  createYahooSearchProvider,
  decodeSearchResultUrl,
  parseDuckDuckGoSearchResults,
  parseYahooSearchResults,
  saysNoResults,
  WebSearchUnavailableError,
  type SearchPageReader,
} from "../src/web-search.js";

function fetched(overrides: Partial<FetchedPage> = {}): FetchedPage {
  return {
    requestedUrl: "https://search.yahoo.com/search?p=test",
    finalUrl: "https://search.yahoo.com/search?p=test",
    httpStatus: 200,
    contentType: "text/html; charset=utf-8",
    html: "",
    bytes: 0,
    truncated: false,
    redirects: 0,
    fetchedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  };
}

function reader(page: FetchedPage | (() => Promise<FetchedPage>)): SearchPageReader {
  return {
    fetch: vi.fn(() => (typeof page === "function" ? page() : Promise.resolve(page))),
  };
}

const DIRECT_RESULT = `
<div class="dd algo algo-sr relsrch">
  <div class="compTitle"><a href="https://www.g2.com/articles/best-crm-software"><h3><span>11 Best CRM Software in 2026 - G2</span></h3></a></div>
  <div class="compText"><p>We evaluated 30+ tools to find the best CRM software.</p></div>
</div>`;

const WRAPPED_RESULT = `
<div class="dd algo algo-sr relsrch">
  <div class="compTitle"><a href="https://r.search.yahoo.com/_ylt=x/RV=2/RE=1/RO=10/RU=https%3a%2f%2fwww.tesla.com%2f/RK=2/RS=y"><h3><span>Tesla</span></h3></a></div>
  <div class="compText"><p>Electric cars, solar and clean energy.</p></div>
</div>`;

const DDG_RESULT = `
<div class="result results_links results_links_deep web-result">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2F&amp;rut=b0e0">OpenAI | Research &amp; Deployment</a>
    </h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2F&amp;rut=b0e0">We believe our research will eventually lead to artificial general intelligence.</a>
  </div>
</div>`;

const DDG_SECOND_RESULT = `
<div class="result results_links results_links_deep web-result">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2Fnews%2F&amp;rut=9999">OpenAI News</a>
    </h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2Fnews%2F&amp;rut=9999">Stay up to speed on the rapid advancement of AI technology.</a>
  </div>
</div>`;

describe("decodeSearchResultUrl", () => {
  it("returns the real destination of a Yahoo redirect, not the redirect", () => {
    expect(
      decodeSearchResultUrl(
        "https://r.search.yahoo.com/_ylt=x/RV=2/RE=1/RO=10/RU=https%3a%2f%2fwww.tesla.com%2f/RK=2/RS=y"
      )
    ).toBe("https://www.tesla.com/");
  });

  it("returns a direct result URL unchanged", () => {
    expect(decodeSearchResultUrl("https://www.g2.com/articles/best-crm-software")).toBe(
      "https://www.g2.com/articles/best-crm-software"
    );
  });

  it("unwraps a DuckDuckGo `uddg` redirect", () => {
    expect(
      decodeSearchResultUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2F&rut=b0e0")
    ).toBe("https://openai.com/");
  });

  it("unwraps a Bing base64url redirect", () => {
    const target = "https://openai.com/";
    const encoded = Buffer.from(target, "utf8").toString("base64url");
    expect(decodeSearchResultUrl(`https://www.bing.com/ck/a?u=a1${encoded}&ntb=1`)).toBe(target);
  });

  it("refuses a non-http address and a search engine's own link", () => {
    expect(decodeSearchResultUrl("javascript:alert(1)")).toBeNull();
    expect(decodeSearchResultUrl("https://search.yahoo.com/search?p=again")).toBeNull();
  });
});

describe("parseYahooSearchResults", () => {
  it("reads the title, the destination and the snippet", () => {
    const results = parseYahooSearchResults(
      `<html><body>${DIRECT_RESULT}${WRAPPED_RESULT}</body></html>`,
      10
    );

    expect(results).toEqual([
      {
        title: "11 Best CRM Software in 2026 - G2",
        url: "https://www.g2.com/articles/best-crm-software",
        snippet: "We evaluated 30+ tools to find the best CRM software.",
      },
      {
        title: "Tesla",
        url: "https://www.tesla.com/",
        snippet: "Electric cars, solar and clean energy.",
      },
    ]);
  });

  it("honours the result limit and removes duplicates", () => {
    const duplicated = `${DIRECT_RESULT}${DIRECT_RESULT}${WRAPPED_RESULT}`;

    expect(parseYahooSearchResults(duplicated, 1)).toHaveLength(1);
    expect(parseYahooSearchResults(duplicated, 10)).toHaveLength(2);
  });

  it("returns nothing for a page with no result blocks", () => {
    expect(parseYahooSearchResults("<html><body>consent</body></html>", 10)).toEqual([]);
  });
});

describe("saysNoResults", () => {
  it("recognises the engine's own words, and does not call an empty page a no-result answer", () => {
    expect(saysNoResults("<p>We did not find results for that query.</p>")).toBe(true);
    expect(saysNoResults("<html><body>Please verify you are human.</body></html>")).toBe(false);
  });
});

describe("createYahooSearchProvider", () => {
  it("builds the query URL and returns the parsed results", async () => {
    const pages = reader(fetched({ html: `<body>${WRAPPED_RESULT}</body>` }));
    const provider = createYahooSearchProvider(pages);

    const results = await provider.search("Tesla official website", 3);

    expect(results).toEqual([
      { title: "Tesla", url: "https://www.tesla.com/", snippet: "Electric cars, solar and clean energy." },
    ]);
    const asked = new URL((pages.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string);
    expect(asked.origin + asked.pathname).toBe("https://search.yahoo.com/search");
    expect(asked.searchParams.get("p")).toBe("Tesla official website");
  });

  it("returns an empty list when the engine really found nothing", async () => {
    const pages = reader(fetched({ html: "<p>We did not find results for that query.</p>" }));
    const provider = createYahooSearchProvider(pages);

    await expect(provider.search("nothing at all", 5)).resolves.toEqual([]);
  });

  it("reports a page it cannot understand as unavailable, never as no results", async () => {
    const pages = reader(fetched({ html: "<html><body>Please verify you are human.</body></html>" }));
    const provider = createYahooSearchProvider(pages, { attempts: 1 });

    await expect(provider.search("test", 5)).rejects.toBeInstanceOf(WebSearchUnavailableError);
  });

  it("retries an HTTP failure and succeeds on the next answer", async () => {
    let call = 0;
    const pages = reader(() => {
      call += 1;
      return Promise.resolve(
        call === 1 ? fetched({ httpStatus: 500, html: "error" }) : fetched({ html: `<body>${DIRECT_RESULT}</body>` })
      );
    });
    const provider = createYahooSearchProvider(pages, { attempts: 2 });

    await expect(provider.search("test", 5)).resolves.toHaveLength(1);
    expect(pages.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a policy refusal", async () => {
    const pages = reader(() =>
      Promise.reject(new PageFetchError("URL_NOT_ALLOWED", "That site is not on this deployment's list of allowed sites."))
    );
    const provider = createYahooSearchProvider(pages, { attempts: 2 });

    await expect(provider.search("test", 5)).rejects.toMatchObject({
      message: "That site is not on this deployment's list of allowed sites.",
    });
    expect(pages.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("parseDuckDuckGoSearchResults", () => {
  it("reads the title, the real destination and the snippet", () => {
    const results = parseDuckDuckGoSearchResults(
      `<html><body>${DDG_RESULT}${DDG_SECOND_RESULT}</body></html>`,
      10
    );

    expect(results).toEqual([
      {
        title: "OpenAI | Research & Deployment",
        url: "https://openai.com/",
        snippet: "We believe our research will eventually lead to artificial general intelligence.",
      },
      {
        title: "OpenAI News",
        url: "https://openai.com/news/",
        snippet: "Stay up to speed on the rapid advancement of AI technology.",
      },
    ]);
  });

  it("honours the result limit and removes duplicates", () => {
    const duplicated = `${DDG_RESULT}${DDG_RESULT}${DDG_SECOND_RESULT}`;

    expect(parseDuckDuckGoSearchResults(duplicated, 1)).toHaveLength(1);
    expect(parseDuckDuckGoSearchResults(duplicated, 10)).toHaveLength(2);
  });

  it("returns nothing for a page with no result blocks", () => {
    expect(parseDuckDuckGoSearchResults("<html><body>consent</body></html>", 10)).toEqual([]);
  });
});

describe("createDuckDuckGoSearchProvider", () => {
  it("asks the HTML endpoint with `q` and returns the parsed results", async () => {
    const pages = reader(fetched({ html: `<body>${DDG_RESULT}</body>` }));
    const provider = createDuckDuckGoSearchProvider(pages);

    const results = await provider.search("OpenAI official website", 5);

    expect(results).toEqual([
      {
        title: "OpenAI | Research & Deployment",
        url: "https://openai.com/",
        snippet: "We believe our research will eventually lead to artificial general intelligence.",
      },
    ]);
    const asked = new URL((pages.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string);
    expect(asked.origin + asked.pathname).toBe("https://html.duckduckgo.com/html/");
    expect(asked.searchParams.get("q")).toBe("OpenAI official website");
  });

  it("returns an empty list when the engine really found nothing", async () => {
    const pages = reader(fetched({ html: "<p>No results.</p>" }));
    const provider = createDuckDuckGoSearchProvider(pages);

    await expect(provider.search("nothing at all", 5)).resolves.toEqual([]);
  });

  it("reports a challenge page as unavailable, never as no results", async () => {
    const pages = reader(fetched({ html: "<html><body>Please verify you are human.</body></html>" }));
    const provider = createDuckDuckGoSearchProvider(pages, { attempts: 1 });

    await expect(provider.search("test", 5)).rejects.toBeInstanceOf(WebSearchUnavailableError);
  });

  it("retries an HTTP failure and succeeds on the next answer", async () => {
    let call = 0;
    const pages = reader(() => {
      call += 1;
      return Promise.resolve(
        call === 1
          ? fetched({ httpStatus: 503, html: "error" })
          : fetched({ html: `<body>${DDG_RESULT}</body>` })
      );
    });
    const provider = createDuckDuckGoSearchProvider(pages, { attempts: 2 });

    await expect(provider.search("test", 5)).resolves.toHaveLength(1);
    expect(pages.fetch).toHaveBeenCalledTimes(2);
  });
});
