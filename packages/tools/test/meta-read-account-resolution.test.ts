// ---------------------------------------------------------------------------
// Which ad account a Meta READ runs against — one answer for four tools.
//
// THE GAP THIS CLOSES. `meta.insights` has resolved its account on the server
// since the model stopped being trusted to copy an id out of a prompt: omit
// the id and the tool asks the authorizer which account this user has. Its
// three siblings — `meta.campaigns`, `meta.adsets`, `meta.ads` — were never
// moved over. They still declared `accountId` REQUIRED and told the model to
// take it "from your system context".
//
// The chat agents have such a context. The task planner has none, and is told
// never to guess a value — so "check the top 5 campaigns tomorrow at 10 AM"
// could not be planned, and therefore could not be scheduled, at all.
//
// The rule now holds for all four, and `meta.insights` is run through the same
// cases below as the reference: if a sibling ever drifts from it, this fails.
//
// What must NOT change is on the same footing as what must: an id the user is
// not authorized for is still refused rather than quietly swapped, and with
// more than one account the server refuses to choose.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import {
  MetaGetAdSetsTool,
  MetaGetAdsTool,
  MetaGetCampaignsTool,
  MetaGetInsightsTool,
} from "../src/tools/meta-ads-tools.js";
import type { MetaAccountAuthorizer, MetaAdsProvider } from "../src/tools/meta-ads-provider.js";
import { createMockMetaProvider } from "../src/tools/meta-ads-mock.js";
import { ToolRegistry } from "../src/registry.js";
import { ToolExecutor } from "../src/executor.js";
import type { AuditLogger, IApprovalManager, IPermissionChecker } from "@jarvis/core";

const MINE = "act_111111111";
const ALSO_MINE = "act_222222222";
const SOMEONE_ELSES = "act_999999999";
const USER = "user-1";

type ReadTool = MetaGetCampaignsTool | MetaGetAdSetsTool | MetaGetAdsTool | MetaGetInsightsTool;

/** The four account-scoped reads, and the provider call each one ends in. */
const TOOLS = [
  ["meta.campaigns", MetaGetCampaignsTool, "getCampaigns"],
  ["meta.adsets", MetaGetAdSetsTool, "getAdSets"],
  ["meta.ads", MetaGetAdsTool, "getAds"],
  // The reference. It behaved this way before this change.
  ["meta.insights", MetaGetInsightsTool, "getInsights"],
] as const;

/** The three that this change brings into line. */
const SIBLINGS = TOOLS.filter(([id]) => id !== "meta.insights");

function authorizerFor(accounts: string[]): MetaAccountAuthorizer {
  return {
    getAuthorizedAccountIds: vi.fn().mockResolvedValue(accounts),
    isAuthorized: vi.fn().mockImplementation(async (_userId: string, id: string) => accounts.includes(id)),
  };
}

function setup(
  Tool: new (provider: MetaAdsProvider, authorizer: MetaAccountAuthorizer) => ReadTool,
  method: "getCampaigns" | "getAdSets" | "getAds" | "getInsights",
  accounts: string[]
) {
  const provider = createMockMetaProvider();
  const call = vi.spyOn(provider, method);
  const authorizer = authorizerFor(accounts);
  return { tool: new Tool(provider, authorizer), call, authorizer };
}

const accountOf = (data: unknown): unknown => (data as { accountId?: unknown }).accountId;

// ---------------------------------------------------------------------------
// The definition the model — and the planner — is shown
// ---------------------------------------------------------------------------

describe("the account id is not something the model has to supply", () => {
  it.each(SIBLINGS)("%s declares accountId optional, in the reference tool's own words", (_id, Tool) => {
    const provider = createMockMetaProvider();
    const authorizer = authorizerFor([MINE]);
    const account = new Tool(provider, authorizer).parameters.find((p) => p.name === "accountId")!;
    const reference = new MetaGetInsightsTool(provider, authorizer).parameters.find((p) => p.name === "accountId")!;

    expect(account.required).toBe(false);
    expect(account.description).toBe(reference.description);
    expect(account.description).toMatch(/OMIT this entirely/);
    expect(account.description).toMatch(/Never invent one/);
  });

  it.each(SIBLINGS)("%s accepts a call with no account id as valid input", (_id, Tool) => {
    const tool = new Tool(createMockMetaProvider(), authorizerFor([MINE]));
    expect(tool.validate({})).toBe(true);
    expect(tool.validate({ limit: 5 })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The six cases, for every tool
// ---------------------------------------------------------------------------

describe.each(TOOLS)("%s — which account it reads", (_id, Tool, method) => {
  it("account omitted, one authorized account: uses that account", async () => {
    const { tool, call, authorizer } = setup(Tool, method, [MINE]);

    const result = await tool.execute({}, { userId: USER });

    expect(result.success).toBe(true);
    expect(accountOf(result.data)).toBe(MINE);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![0]).toBe(MINE);
    // Asked of the authorizer, for THIS user — not taken from anywhere else.
    expect(vi.mocked(authorizer.getAuthorizedAccountIds).mock.calls[0]![0]).toBe(USER);
  });

  it("account omitted, no connected account: refuses, and says to connect one", async () => {
    const { tool, call } = setup(Tool, method, []);

    const result = await tool.execute({}, { userId: USER });

    expect(result.success).toBe(false);
    expect(result.error).toBe("No Meta ad account is connected. Connect a Meta account before asking for ad data.");
    expect(call).not.toHaveBeenCalled();
  });

  it("account omitted, several authorized accounts: refuses to choose between them", async () => {
    const { tool, call } = setup(Tool, method, [MINE, ALSO_MINE]);

    const result = await tool.execute({}, { userId: USER });

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "You have 2 Meta ad accounts connected. Tell me which one you mean and I'll pull the data for it."
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("an authorized account named explicitly: uses exactly that one", async () => {
    // Two are authorized and the SECOND is named, so a tool that fell back to
    // "the first authorized account" would be caught here.
    const { tool, call, authorizer } = setup(Tool, method, [MINE, ALSO_MINE]);

    const result = await tool.execute({ accountId: ALSO_MINE }, { userId: USER });

    expect(result.success).toBe(true);
    expect(accountOf(result.data)).toBe(ALSO_MINE);
    expect(call.mock.calls[0]![0]).toBe(ALSO_MINE);
    // The authorizer is still asked — about this user and this account.
    expect(vi.mocked(authorizer.isAuthorized).mock.calls[0]!.slice(0, 2)).toEqual([USER, ALSO_MINE]);
  });

  it("an unauthorized account named explicitly: refused, never swapped for an authorized one", async () => {
    // The user HAS one authorized account. A well-formed id that is not theirs
    // must still fail — falling back here would turn an access attempt into a
    // successful read of something else.
    const { tool, call } = setup(Tool, method, [MINE]);

    const result = await tool.execute({ accountId: SOMEONE_ELSES }, { userId: USER });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Not authorized to access this Meta account");
    expect(call).not.toHaveBeenCalled();
  });

  it("a malformed account id is treated as not given: the user's one account is used", async () => {
    // A placeholder is what a model writes when it does not know the id —
    // "meta-ad-account-id", an example copied from documentation. It names no
    // account, so it cannot be an attempt on someone else's.
    const { tool, call } = setup(Tool, method, [MINE]);

    const result = await tool.execute({ accountId: "meta-ad-account-id" }, { userId: USER });

    expect(result.success).toBe(true);
    expect(accountOf(result.data)).toBe(MINE);
    expect(call.mock.calls[0]![0]).toBe(MINE);
  });

  it("a malformed account id with several accounts connected is still not a guess", async () => {
    const { tool, call } = setup(Tool, method, [MINE, ALSO_MINE]);

    const result = await tool.execute({ accountId: "meta-ad-account-id" }, { userId: USER });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^You have 2 Meta ad accounts connected\./);
    expect(call).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Through the executor — the path a planned or scheduled task takes
// ---------------------------------------------------------------------------

describe("through ToolExecutor, with nothing but the caller's identity", () => {
  const permissions: IPermissionChecker = { hasPermission: () => true };
  const approvals = {
    requestApproval: vi.fn(),
    findExistingForTool: vi.fn().mockResolvedValue(null),
  } as unknown as IApprovalManager;
  const audit: AuditLogger = { log: vi.fn().mockResolvedValue(undefined) };

  function executorWith(accounts: string[]) {
    const provider = createMockMetaProvider();
    const authorizer = authorizerFor(accounts);
    const registry = new ToolRegistry();
    registry.register(new MetaGetCampaignsTool(provider, authorizer));
    registry.register(new MetaGetAdSetsTool(provider, authorizer));
    registry.register(new MetaGetAdsTool(provider, authorizer));
    return { executor: new ToolExecutor(registry, permissions, approvals, audit), provider, authorizer };
  }

  it.each(["meta.campaigns", "meta.adsets", "meta.ads"])(
    "%s with no account id is valid input and runs on the caller's account",
    async (toolId) => {
      const { executor, authorizer } = executorWith([MINE]);

      const result = await executor.execute({ toolId, params: { limit: 5 }, userId: USER, role: "admin", traceId: "t" });

      expect(result.status).toBe("completed");
      expect(accountOf(result.result!.data)).toBe(MINE);
      expect(vi.mocked(authorizer.getAuthorizedAccountIds).mock.calls[0]![0]).toBe(USER);
    }
  );

  it.each(["meta.campaigns", "meta.adsets", "meta.ads"])(
    "%s still refuses an account the caller is not authorized for",
    async (toolId) => {
      const { executor } = executorWith([MINE]);

      const result = await executor.execute({
        toolId,
        params: { accountId: SOMEONE_ELSES },
        userId: USER,
        role: "admin",
        traceId: "t",
      });

      expect(result.result?.success ?? false).toBe(false);
      expect(JSON.stringify(result)).toContain("Not authorized to access this Meta account");
    }
  );
});
