// ---------------------------------------------------------------------------
// @jarvis/browser — Sprint 7.
//
// The only package that knows how to drive a browser. Everything above it
// (tools, agent, container) talks to `BrowserRuntimePort` / `BrowserSessionPort`
// from @jarvis/core, so Playwright never appears in the tool layer's types.
// ---------------------------------------------------------------------------

export * from "./ip-rules.js";
export * from "./host-rules.js";
export * from "./navigation-policy.js";
export * from "./config.js";
export * from "./download.js";
export * from "./runtime.js";
// Phase 15 — one bounded, address-pinned GET of a public page, under the same
// navigation policy. No browser is involved and none is needed.
export * from "./page-fetcher.js";
// Reliability Fix 01 — public web search over a results page, read through the
// same fetcher and the same navigation policy. No second page reader.
export * from "./web-search.js";
export {
  BrowserSession,
  type BrowserSessionDeps,
  type PageLike,
  type ContextLike,
  type RouteLike,
  type ResponseLike,
  type DownloadLike,
} from "./session.js";
