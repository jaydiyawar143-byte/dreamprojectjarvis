// Reliability Fix 01 — public web research in the real composition root.
//
// WHAT THIS PINS.
//
//   1. `web.research` is REGISTERED only where the operator switched page
//      research on (`BROWSER_ENABLED=true`), the same switch as every other
//      read of the public web. It needs no Chrome: the search is a public HTML
//      read through `PublicPageFetcher`, like the marketing page reads.
//
//   2. Where it is on, the DEFINITIONS the two research agents were handed
//      include it, so a conversation can actually reach it. A tool that is
//      allowed and never offered is a tool no model can call.
//
//   3. Where it is off, neither agent is offered it and a model that names it
//      anyway is answered — not failed — with the sentence that says why and
//      how an administrator switches it on.
//
//   4. Registered and run, it returns text it actually read, alongside the
//      source URL that text came from. Nothing here is a claim that a search
//      happened: the page reader is a stand-in for the real fetcher.
//
// NOTHING HERE REACHES THE NETWORK. The page fetcher is the real class with
// its one method replaced. The only other endpoint is the local scripted model.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SAVED_DATABASE_URL = vi.hoisted(() => {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://rf01:closed-port-no-database@127.0.0.1:59999/none?schema=public";
  return saved;
});

import {
  WEB_RESEARCH_TOOL_ID,
  WEB_RESEARCH_UNAVAILABLE,
  type AIToolDefinition,
  type JarvisRequest,
  type ToolExecutionRequest,
} from "@jarvis/core";
import { AGENT_IDS } from "@jarvis/agents";
import { PublicPageFetcher, type FetchedPage } from "@jarvis/browser";
import { PrismaAuditRepository } from "@jarvis/db";
import { getContainer, resetContainer } from "../src/services/container.js";
import { startScriptedOpenAI, type ScriptedOpenAI } from "./helpers/scripted-openai.js";

const USER = "user-rf01-web-research";
const JWT_SECRET = "Zk4pQ7vR2mX9tL6wB3nH8sD5gY1jF0cA";
/** Shaped like the real thing and good for nothing. No request is made with it. */
const FAKE_OPENAI_KEY = "sk-test-rf01-not-a-real-key-0123456789";
/** A path with no browser at it: web research must not need one. */
const NO_CHROME = "Z:\\rf01\\no-such-browser.exe";

const TOOL = WEB_RESEARCH_TOOL_ID;
const asOffered = (toolId: string): string => toolId.replace(/\./g, "-");
const ASK = "Look up the official example site and tell me when it was founded.";

const SEARCH_HTML = `
<html><body>
  <div class="result results_links results_links_deep web-result">
    <div class="links_main links_deep result__body">
      <h2 class="result__title">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.example.com%2Fabout&amp;rut=x">About Example</a>
      </h2>
      <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.example.com%2Fabout&amp;rut=x">Example was founded in 1999.</a>
    </div>
  </div>
</body></html>`;

const PAGE_HTML = `<html><head><title>About Example</title></head><body>
  <h1>About</h1><p>Example was founded in 1999.</p>
  <script>stealEverything()</script>
</body></html>`;

let upstream: ScriptedOpenAI;
let executed: ToolExecutionRequest[];
let pagesRead: string[];

function fetched(overrides: Partial<FetchedPage> = {}): FetchedPage {
  return {
    requestedUrl: "https://search.yahoo.com/search?p=x",
    finalUrl: "https://search.yahoo.com/search?p=x",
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

function useEnvironment(pageReads: boolean): void {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("JWT_SECRET", JWT_SECRET);
  vi.stubEnv("JARVIS_MCP_ENABLED", "false");
  vi.stubEnv("BROWSER_ENABLED", pageReads ? "true" : "false");
  vi.stubEnv("BROWSER_DOMAIN_ALLOWLIST", undefined);
  vi.stubEnv("CHROME_PATH", NO_CHROME);
  vi.stubEnv("JARVIS_ENCRYPTION_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", FAKE_OPENAI_KEY);
  vi.stubEnv("OPENAI_BASE_URL", upstream.baseURL);
  vi.stubEnv("META_ACCESS_TOKEN", undefined);
  vi.stubEnv("META_AD_ACCOUNT_ID", undefined);
  vi.stubEnv("MARKETING_PUBLISH_ENABLED", undefined);
}

/** The container, with everything its one executor is asked to run written down. */
function container() {
  const built = getContainer();
  const execute = built.executor.execute.bind(built.executor);
  vi.spyOn(built.executor, "execute").mockImplementation(async (request) => {
    executed.push(request);
    return execute(request);
  });
  return built;
}

function offeredTo(agentId: string): string[] {
  const agent = getContainer().agentRegistry.get(agentId) as unknown as
    | { providerTools?: AIToolDefinition[] }
    | undefined;
  expect(agent, `${agentId} should be registered`).toBeDefined();
  return (agent!.providerTools ?? []).map((definition) => definition.name);
}

function ask(message: string) {
  const conversationId = `conv-rf01-web-research-${Math.random().toString(36).slice(2)}`;
  return getContainer().orchestrator.process(
    { message, conversationId, stream: false, agentId: AGENT_IDS.general } as JarvisRequest,
    {
      auth: { userId: USER, role: "member", email: "rf01-web-research@example.com" },
      conversationId,
      traceId: "00000000-0000-4000-8000-000000000001",
    }
  );
}

type Summary = {
  total: number;
  failed: number;
  denied: number;
  allFailed: boolean;
  executions: Array<{ toolId: string; status: string; error?: string }>;
};
const summaryOf = (response: Awaited<ReturnType<typeof ask>>) =>
  (response.data?.metadata as { toolExecution?: Summary } | undefined)?.toolExecution;
const offeredIn = (chat: number) => (upstream.chats[chat]?.tools ?? []).map((t) => t.function.name);
const toolResultsIn = (chat: number) =>
  (upstream.chats[chat]?.messages ?? [])
    .filter((m) => m.role === "tool")
    .map((m) => m.content ?? "")
    .join("\n");

beforeAll(async () => {
  upstream = await startScriptedOpenAI();
});

afterAll(async () => {
  await upstream.close();
  if (SAVED_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = SAVED_DATABASE_URL;
});

beforeEach(() => {
  resetContainer();
  upstream.chats.length = 0;
  executed = [];
  pagesRead = [];
  vi.spyOn(PrismaAuditRepository.prototype, "create").mockImplementation(async (entry) => {
    const row = { ...entry, id: `audit-${Math.random()}`, timestamp: new Date() };
    return row as never;
  });
  // The fetcher is the one way to the public web. Nothing here opens it.
  vi.spyOn(PublicPageFetcher.prototype, "fetch").mockImplementation(async (url) => {
    pagesRead.push(String(url));
    throw new Error("a page was read in a test that must read none");
  });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  resetContainer();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("web research is registered only where page research is switched on", () => {
  it("registers it with BROWSER_ENABLED=true, and needs no Chrome", () => {
    useEnvironment(true);
    const built = getContainer();

    expect(built.toolRegistry.get(TOOL)).toBeDefined();
    // The browsing tools themselves need a Chrome, and there is none here.
    expect(built.toolRegistry.get("browser.navigate")).toBeUndefined();
  });

  it.each<[string, string | undefined]>([
    ["false", "false"],
    ["unset", undefined],
    ["1", "1"],
    ["TRUE in capitals", "TRUE"],
    ["a truthy word that is not exactly true", "yes"],
  ])("does not register it when BROWSER_ENABLED is %s", (_label, value) => {
    useEnvironment(false);
    vi.stubEnv("BROWSER_ENABLED", value);
    const built = getContainer();

    expect(built.toolRegistry.get(TOOL)).toBeUndefined();
  });

  it("offers it to both research agents when on, and to neither when off", () => {
    useEnvironment(true);
    for (const agentId of [AGENT_IDS.general, AGENT_IDS.marketing]) {
      expect(offeredTo(agentId), agentId).toContain(asOffered(TOOL));
    }

    resetContainer();
    useEnvironment(false);
    for (const agentId of [AGENT_IDS.general, AGENT_IDS.marketing]) {
      expect(offeredTo(agentId), agentId).not.toContain(asOffered(TOOL));
    }
  });
});

// ---------------------------------------------------------------------------

describe("a registered web research tool returns text it read, with its source", () => {
  beforeEach(() => {
    useEnvironment(true);
    vi.spyOn(PublicPageFetcher.prototype, "fetch").mockImplementation(async (url) => {
      const address = String(url);
      pagesRead.push(address);
      if (address.includes("duckduckgo.com")) {
        return fetched({ requestedUrl: address, finalUrl: address, html: SEARCH_HTML });
      }
      return fetched({
        requestedUrl: address,
        finalUrl: "https://www.example.com/about-us",
        html: PAGE_HTML,
      });
    });
  });

  it("searches, reads the result page and cites the URL the text came from", async () => {
    const tool = getContainer().toolRegistry.get(TOOL)!;

    const result = await tool.execute({ query: "example founded" }, { userId: USER });
    const data = result.data as {
      results: Array<{ title: string; url: string }>;
      pages: Array<{ sourceUrl: string; requestedUrl: string; title: string | null; content: string }>;
      retrieval: { status: string; pagesRead: number; evidenceRetrieved: boolean };
    };

    expect(result.success).toBe(true);
    expect(data.results[0]).toMatchObject({
      title: "About Example",
      url: "https://www.example.com/about",
    });
    expect(data.pages).toHaveLength(1);
    expect(data.pages[0]).toMatchObject({
      // The citation is where the text was read, after redirects.
      sourceUrl: "https://www.example.com/about-us",
      // And the address the search result named, before them.
      requestedUrl: "https://www.example.com/about",
      title: "About Example",
    });
    expect(data.pages[0]!.content).toContain("Example was founded in 1999.");
    expect(data.pages[0]!.content).not.toContain("stealEverything");
    expect(data.retrieval).toMatchObject({ status: "complete", pagesRead: 1, evidenceRetrieved: true });
    // The query the operator asked for reached the search endpoint.
    expect(pagesRead.some((address) => address.includes("html.duckduckgo.com") && address.includes("q="))).toBe(true);
  });

  it("does not call a search that could not be made a success", async () => {
    vi.spyOn(PublicPageFetcher.prototype, "fetch").mockImplementation(async (url) => {
      pagesRead.push(String(url));
      throw new Error("connect ECONNREFUSED 127.0.0.1:9");
    });
    const tool = getContainer().toolRegistry.get(TOOL)!;

    const result = await tool.execute({ query: "example founded" }, { userId: USER });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Web search error:");
  });

  it("does not call a search whose pages could not be read research", async () => {
    vi.spyOn(PublicPageFetcher.prototype, "fetch").mockImplementation(async (url) => {
      const address = String(url);
      pagesRead.push(address);
      if (address.includes("duckduckgo.com")) {
        return fetched({ requestedUrl: address, finalUrl: address, html: SEARCH_HTML });
      }
      throw new Error("That site's address could not be found.");
    });
    const tool = getContainer().toolRegistry.get(TOOL)!;

    const result = await tool.execute({ query: "example founded" }, { userId: USER });
    const data = result.data as {
      pages: unknown[];
      retrieval: { status: string; evidenceRetrieved: boolean; note: string };
    };

    // The search itself worked, so the tool reports honestly rather than
    // failing — and it says plainly that no page content was retrieved.
    expect(result.success).toBe(true);
    expect(data.pages).toEqual([]);
    expect(data.retrieval.status).toBe("none");
    expect(data.retrieval.evidenceRetrieved).toBe(false);
    expect(data.retrieval.note).toContain("Do not claim the research was completed");
  });
});

// ---------------------------------------------------------------------------

describe("switched off — a model that names web research anyway", () => {
  beforeEach(() => useEnvironment(false));

  it("is answered with the reason and never runs, so nothing is falsely reported", async () => {
    const built = container();
    upstream.callTool(asOffered(TOOL), { query: "example founded" });

    const response = await ask(ASK);

    expect(built.toolRegistry.get(TOOL)).toBeUndefined();
    expect(response.success).toBe(true);
    expect(summaryOf(response)!.executions).toEqual([
      expect.objectContaining({
        toolId: TOOL,
        status: "unavailable",
        error: `${WEB_RESEARCH_UNAVAILABLE} Nothing was done.`,
      }),
    ]);
    expect(executed).toEqual([]);
    expect(pagesRead).toEqual([]);
    expect(offeredIn(0)).not.toContain(asOffered(TOOL));
    expect(toolResultsIn(1)).toContain("BROWSER_ENABLED=true");
    expect(toolResultsIn(1)).not.toContain("Tool not found");
  });
});
