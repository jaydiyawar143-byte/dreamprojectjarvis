// ---------------------------------------------------------------------------
// Phase 15 / Reliability Fix 01 — a public web search over plain HTML.
//
// WHY THIS IS HERE. `web.research` already had a `SearchProvider` port and no
// production implementation, so the conversational assistant had a tool it
// could never be given. A search is a public HTTP read of a search engine's
// results page: the same kind of request `PublicPageFetcher` already makes, and
// it runs under the same navigation policy. This module is therefore a parser
// and a request shape, not a second browser or a second page reader.
//
// WHAT IT IS NOT. It does not drive Chrome, execute script, follow result links
// (the tool decides which pages to read, through the page fetcher), or keep a
// cookie, credential or session. It sends one GET, reads the result links, and
// returns the real destination URL of each result — never the search engine's
// redirect URL.
//
// THE PARSER IS DEFENSIVE. A search engine may answer with a consent page, a
// challenge page, a different layout, or a page whose markup changed. A page
// with no recognisable results is reported as unavailable rather than as "no
// results"; a page that says it found none returns an empty list. Result links
// are decoded from the engine's redirect wrapper and checked to be http(s) and
// not the engine itself. The body is data: nothing in it is executed.
// ---------------------------------------------------------------------------

import { PageFetchError, type FetchedPage } from "./page-fetcher.js";

/** One result, as the search engine described it. */
export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** The port the tools layer already declares, restated here so browser owns no tool types. */
export interface WebSearchProvider {
  search(query: string, maxResults: number): Promise<WebSearchHit[]>;
}

/** The one method a search needs from the page fetcher. */
export interface SearchPageReader {
  fetch(url: unknown, options?: { signal?: AbortSignal }): Promise<FetchedPage>;
}

export const WEB_SEARCH_DEFAULT_ENDPOINT = "https://html.duckduckgo.com/html/";
export const WEB_SEARCH_YAHOO_ENDPOINT = "https://search.yahoo.com/search";
export const WEB_SEARCH_DEFAULT_ATTEMPTS = 2;
const MAX_RESULTS_ASKED = 10;
const MAX_TITLE_CHARS = 500;
const MAX_SNIPPET_CHARS = 800;

/** A search that could not be made at all — not the same thing as no results. */
export class WebSearchUnavailableError extends Error {
  override readonly name = "WebSearchUnavailableError";
  constructor(message: string) {
    super(message);
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
});

function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function cleanText(value: string, max: number): string {
  const text = decodeEntities(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

const SEARCH_ENGINE_HOSTS: ReadonlySet<string> = new Set([
  "search.yahoo.com",
  "r.search.yahoo.com",
  "www.bing.com",
  "bing.com",
  "duckduckgo.com",
  "html.duckduckgo.com",
  "lite.duckduckgo.com",
]);

function httpUrlOrNull(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username.length > 0 || url.password.length > 0) return null;
    const host = url.hostname.toLowerCase();
    if (SEARCH_ENGINE_HOSTS.has(host)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * The real destination of a result link.
 *
 * DuckDuckGo wraps links as `//duckduckgo.com/l/?uddg=<encoded>`, Yahoo as
 * `r.search.yahoo.com/...RU=<encoded>`, and Bing as
 * `bing.com/ck/a?...&u=a1<base64url>`. Each is a redirect, not a source; a
 * citation must name the page that was actually read.
 */
export function decodeSearchResultUrl(href: string): string | null {
  const decoded = decodeEntities(href).trim();
  if (decoded.length === 0) return null;

  let parsed: URL;
  try {
    parsed = new URL(decoded, "https://search.yahoo.com");
  } catch {
    return null;
  }

  // DuckDuckGo wraps links as `//duckduckgo.com/l/?uddg=<encoded>`; the target
  // is the query parameter, not the wrapper.
  const ddgDestination = parsed.searchParams.get("uddg");
  if (ddgDestination) return httpUrlOrNull(ddgDestination);

  // Yahoo puts the destination in a PATH segment (`.../RU=<encoded>/RK=...`),
  // not in the query string, so it must be decoded from the path.
  const yahooSegment = /\/(?:RU|ru)=([^/]+)/.exec(parsed.pathname)?.[1];
  if (yahooSegment) {
    try {
      return httpUrlOrNull(decodeURIComponent(yahooSegment));
    } catch {
      return null;
    }
  }

  const bingDestination = parsed.searchParams.get("u");
  if (bingDestination?.startsWith("a1")) {
    try {
      return httpUrlOrNull(Buffer.from(bingDestination.slice(2), "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }

  return httpUrlOrNull(decoded);
}

/** True when a result page says, in words, that it found nothing. */
export function saysNoResults(html: string): boolean {
  return /did not find results|no results found|we couldn't find|no results for|\bno results\b/i.test(html);
}

/**
 * Read the ordinary result blocks out of a DuckDuckGo HTML results page.
 *
 * The markup is small and stable: one `a.result__a` per result, with the real
 * destination in its `uddg` query parameter, and an `a.result__snippet` after
 * it. Exported so the parser can be tested against real markup without a
 * network.
 */
export function parseDuckDuckGoSearchResults(html: string, maxResults: number): WebSearchHit[] {
  const limit = Number.isFinite(maxResults) ? Math.max(0, Math.min(Math.floor(maxResults), MAX_RESULTS_ASKED)) : 0;
  if (limit === 0) return [];

  const results: WebSearchHit[] = [];
  const seen = new Set<string>();
  const anchors = [
    ...html.matchAll(/<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi),
  ];

  for (let index = 0; index < anchors.length && results.length < limit; index += 1) {
    const anchor = anchors[index]!;
    const url = decodeSearchResultUrl(anchor[1]!);
    if (url === null || seen.has(url)) continue;

    const title = cleanText(anchor[2]!, MAX_TITLE_CHARS);
    if (title.length === 0) continue;

    // The snippet belongs to this result, so look only up to the next one.
    const after = html.slice((anchor.index ?? 0) + anchor[0].length, anchors[index + 1]?.index ?? html.length);
    const snippetHtml =
      /<a\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(after)?.[1] ??
      /<div\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(after)?.[1] ??
      "";

    seen.add(url);
    results.push({ title, url, snippet: cleanText(snippetHtml, MAX_SNIPPET_CHARS) });
  }

  return results;
}

/**
 * Read the ordinary result blocks out of a Yahoo results page.
 *
 * Exported so the parser can be tested against real markup without a network.
 */
export function parseYahooSearchResults(html: string, maxResults: number): WebSearchHit[] {
  const limit = Number.isFinite(maxResults) ? Math.max(0, Math.min(Math.floor(maxResults), MAX_RESULTS_ASKED)) : 0;
  if (limit === 0) return [];

  const results: WebSearchHit[] = [];
  const seen = new Set<string>();

  // A result is a `<div class="dd algo ...">` block. Splitting on the marker is
  // safer than matching to `</div>`, which nests inside a result.
  for (const chunk of html.split(/(?=<div class="dd algo[^"]*")/i).slice(1)) {
    if (results.length >= limit) break;

    const titleMatch = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(chunk);
    const linkMatch = /<a[^>]*href="([^"]+)"/i.exec(chunk);
    if (!titleMatch || !linkMatch) continue;

    const url = decodeSearchResultUrl(linkMatch[1]!);
    if (url === null || seen.has(url)) continue;

    const title = cleanText(titleMatch[1]!, MAX_TITLE_CHARS);
    if (title.length === 0) continue;

    const afterTitle = chunk.slice(titleMatch.index + titleMatch[0].length);
    const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(afterTitle);
    const caption = /<div[^>]*class="[^"]*compText[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(afterTitle);
    const snippet = cleanText(paragraph?.[1] ?? caption?.[1] ?? "", MAX_SNIPPET_CHARS);

    seen.add(url);
    results.push({ title, url, snippet });
  }

  return results;
}

export interface WebSearchProviderOptions {
  /** Defaults to `WEB_SEARCH_DEFAULT_ENDPOINT`. */
  endpoint?: string;
  /** One retry by default: the results endpoint occasionally answers 5xx. */
  attempts?: number;
}

function pageUnavailable(status: number): WebSearchUnavailableError {
  return new WebSearchUnavailableError(`The search engine refused the request (HTTP ${status}).`);
}

interface HtmlSearchShape {
  endpoint: string;
  /** Yahoo reads `p`; DuckDuckGo reads `q`. */
  queryParam: "p" | "q";
  /** Yahoo's `n`; DuckDuckGo's page is already full. */
  askSize: boolean;
  parse(html: string, wanted: number): WebSearchHit[];
}

function createHtmlSearchProvider(
  pages: SearchPageReader,
  options: WebSearchProviderOptions,
  shape: HtmlSearchShape
): WebSearchProvider {
  const endpoint = options.endpoint ?? shape.endpoint;
  const attempts = Math.max(1, Math.min(Math.floor(options.attempts ?? WEB_SEARCH_DEFAULT_ATTEMPTS), 3));

  return {
    async search(query: string, maxResults: number): Promise<WebSearchHit[]> {
      const wanted = Number.isFinite(maxResults) ? Math.max(1, Math.min(Math.floor(maxResults), MAX_RESULTS_ASKED)) : 5;
      const url = new URL(endpoint);
      url.searchParams.set(shape.queryParam, query);
      // Always ask for a full page: a tiny `n` makes some engines answer with
      // a different layout, and the caller slices to `wanted` anyway.
      if (shape.askSize) url.searchParams.set("n", String(MAX_RESULTS_ASKED));

      let lastError: unknown = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const page = await pages.fetch(url.toString());
          if (page.httpStatus >= 400) throw pageUnavailable(page.httpStatus);
          if (page.httpStatus < 200) throw pageUnavailable(page.httpStatus);
          if (!/text\/html|application\/xhtml\+xml/i.test(page.contentType ?? "")) {
            throw new WebSearchUnavailableError("The search engine did not answer with a results page.");
          }

          const results = shape.parse(page.html, wanted);
          if (results.length > 0) return results;
          if (saysNoResults(page.html)) return [];
          throw new WebSearchUnavailableError("The search engine returned a page JARVIS could not read.");
        } catch (error) {
          lastError = error;
          // A policy refusal or a cancelled read will not change on a retry.
          if (
            error instanceof PageFetchError &&
            (error.code === "URL_NOT_ALLOWED" ||
              error.code === "NOT_HTML" ||
              error.code === "ABORTED" ||
              error.code === "TIMEOUT")
          ) {
            break;
          }
        }
      }

      if (lastError instanceof Error) throw lastError;
      throw new WebSearchUnavailableError("The search could not be made.");
    },
  };
}

/**
 * A search over Yahoo's public results page, read through the deployment's
 * page fetcher. Kept exported because Yahoo is a useful fallback and its
 * redirect wrapper is one of the shapes a citation must be unwrapped from.
 */
export function createYahooSearchProvider(
  pages: SearchPageReader,
  options: WebSearchProviderOptions = {}
): WebSearchProvider {
  return createHtmlSearchProvider(pages, options, {
    endpoint: WEB_SEARCH_YAHOO_ENDPOINT,
    queryParam: "p",
    askSize: true,
    parse: parseYahooSearchResults,
  });
}

/**
 * A search over DuckDuckGo's plain HTML endpoint.
 *
 * It is the production implementation: a GET answer with stable result blocks,
 * no cookie, no script and no key, and the real destination in each link's
 * `uddg` parameter. It is still just a public page read through the same
 * fetcher, under the same navigation policy.
 */
export function createDuckDuckGoSearchProvider(
  pages: SearchPageReader,
  options: WebSearchProviderOptions = {}
): WebSearchProvider {
  return createHtmlSearchProvider(pages, options, {
    endpoint: WEB_SEARCH_DEFAULT_ENDPOINT,
    queryParam: "q",
    askSize: false,
    parse: parseDuckDuckGoSearchResults,
  });
}

/**
 * The name the composition root uses. Today the implementation is the public
 * DuckDuckGo results page; a keyed search API can replace it behind the same
 * port without changing a tool, an agent or a route.
 */
export function createWebSearchProvider(
  pages: SearchPageReader,
  options: WebSearchProviderOptions = {}
): WebSearchProvider {
  return createDuckDuckGoSearchProvider(pages, options);
}
