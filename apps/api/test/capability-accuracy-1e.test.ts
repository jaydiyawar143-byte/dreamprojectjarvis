// ---------------------------------------------------------------------------
// Phase 1E — capability accuracy.
//
// Pins the corrections from the runtime-accuracy investigation:
//
//   1. A permission that was never GRANTED is a missing permission, not an
//      approval requirement, and Gmail, Drive and Calendar are kept apart from
//      Google Ads when their states differ.
//   2. A write into JARVIS's own store is a write, and is not a change outside
//      JARVIS. The marketing report says which advertising sources it can use.
//   3. Discovery keeps the caller's identity and says when state was unread.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import type { ITool, IntegrationView, RiskLevel } from "@jarvis/core";
import { answerCapabilityQuestion, buildCapabilityBriefing } from "@jarvis/core";
import { GetAvailableCapabilitiesTool } from "@jarvis/tools";
import { CapabilityService, type IntegrationStateReader } from "../src/services/capabilities/capability-service.js";

function tool(id: string, risk: RiskLevel = "READ_ONLY", permissions: string[] = ["read"]): ITool {
  return {
    id,
    name: id,
    description: `Tool ${id}`,
    category: "system",
    risk,
    parameters: [],
    requiresApproval: risk !== "READ_ONLY" && risk !== "LOW_IMPACT",
    requiredPermissions: permissions,
    version: "1.0.0",
    enabled: true,
    execute: async () => ({ success: true }),
    validate: () => true,
  } as unknown as ITool;
}

function integration(over: Partial<IntegrationView> & { id: string }): IntegrationView {
  return {
    name: over.id,
    subtitle: "",
    category: "advertising",
    configKind: "form",
    connection: "NOT_CONNECTED",
    health: "NOT_CONNECTED",
    detail: "Nothing configured.",
    account: null,
    config: [],
    configComplete: false,
    missingConfig: [],
    permissions: [],
    actions: [],
    enabledServices: [],
    usage: null,
    lastTestedAt: null,
    lastSuccessfulSyncAt: null,
    lastError: null,
    effectiveSource: "none",
    supportedCommands: [],
    ...over,
  } as IntegrationView;
}

type Perm = IntegrationView["permissions"][number];
const perm = (id: string, service: string | undefined, access: "read" | "write", granted: boolean): Perm =>
  ({ id, label: `${access} ${service ?? id}`, granted, access, ...(service ? { service } : {}) }) as Perm;

/** Google connected for Ads ONLY: the progressive-consent default. */
const GOOGLE_ADS_ONLY = integration({
  id: "google",
  name: "Google",
  category: "google",
  configKind: "oauth",
  connection: "CONNECTED",
  health: "DEGRADED",
  detail: "Connected.",
  permissions: [
    perm("openid", undefined, "read", true),
    perm("ads", "ads", "read", true),
    perm("gmail", "gmail", "read", false),
    perm("drive", "drive", "read", false),
    perm("calendar", "calendar", "read", false),
    perm("gmail_w", "gmail", "write", false),
  ],
});

function serviceWith(tools: ITool[], integrations: IntegrationView[] | null, spy?: (userId: string) => void) {
  const reader: IntegrationStateReader = {
    listIntegrations: async (userId) => {
      spy?.(userId);
      return integrations;
    },
  };
  return new CapabilityService({
    toolRegistry: { getAll: () => tools },
    integrations: reader,
    allowedToolIds: new Set(tools.map((t) => t.id)),
  });
}

const GOOGLE_TOOLS = [
  tool("google.accounts"),
  tool("gmail.listUnread"),
  tool("drive.searchFiles"),
  tool("calendar.listUpcomingEvents"),
];

// ---------------------------------------------------------------------------

describe("Google: a missing permission is not an approval requirement", () => {
  it("shows Ads available while Gmail, Drive and Calendar are each PERMISSION_MISSING", async () => {
    const report = await serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY]).report("u1");
    const by = (id: string) => report.capabilities.find((c) => c.id === id)!;

    expect(by("google.accounts").availability).toBe("EXECUTABLE");
    for (const id of ["gmail.listUnread", "drive.searchFiles", "calendar.listUpcomingEvents"]) {
      expect(by(id).availability, id).toBe("PERMISSION_MISSING");
    }
    // Each names ITS OWN service, so they can be told apart.
    expect(by("gmail.listUnread").reason).toMatch(/Gmail/);
    expect(by("drive.searchFiles").reason).toMatch(/Drive/);
    expect(by("calendar.listUpcomingEvents").reason).toMatch(/Calendar/);
    expect(by("gmail.listUnread").service).toBe("gmail");
  });

  it("never says a missing permission needs approval, and says it is not an approval", async () => {
    const report = await serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY]).report("u1");
    for (const c of report.capabilities.filter((x) => x.availability === "PERMISSION_MISSING")) {
      expect(c.reason).not.toMatch(/approval|confirm/i);
      expect(c.requiredAction).toMatch(/not an action approval/i);
    }
  });

  it("gives a missing WRITE permission requiresConfirmation: false, and a granted one true", async () => {
    const granted = integration({
      ...GOOGLE_ADS_ONLY,
      id: "google",
      permissions: [perm("gmail_w", "gmail", "write", true), perm("drive_w", "drive", "write", false)],
    });
    const { permissions } = await serviceWith([], [granted]).permissions("u1");
    expect(permissions.find((p) => p.id === "gmail_w")!.requiresConfirmation).toBe(true);
    expect(permissions.find((p) => p.id === "drive_w")!.requiresConfirmation).toBe(false);
  });

  it("does not label a permission-blocked planner 'needs approval', but keeps it where approval is the real gate", async () => {
    const planner = tool("google.plan.gmail.createDraft", "LOW_IMPACT", ["read", "write"]);

    const blocked = await serviceWith([planner], [GOOGLE_ADS_ONLY]).report("u1");
    const missing = blocked.capabilities.find((c) => c.id === planner.id)!;
    expect(missing.availability).toBe("PERMISSION_MISSING");
    expect(missing.label).not.toMatch(/needs approval/i);

    const withWrite = integration({
      ...GOOGLE_ADS_ONLY,
      id: "google",
      permissions: [perm("gmail", "gmail", "write", true)],
    });
    const ok = (await serviceWith([planner], [withWrite]).report("u1")).capabilities.find((c) => c.id === planner.id)!;
    expect(ok.availability).toBe("REQUIRES_CONFIRMATION");
    expect(ok.label).toMatch(/needs approval/i);
  });

  it("keeps distinct Google permission gaps separate in the briefing", async () => {
    const report = await serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY]).report("u1");
    const briefing = buildCapabilityBriefing(report);

    const what = briefing.unavailable.map((u) => u.what);
    expect(what).toEqual(expect.arrayContaining([expect.stringMatching(/Gmail/), expect.stringMatching(/Drive/), expect.stringMatching(/Calendar/)]));
    expect(new Set(what).size).toBe(what.length);
    // Ads is not among the blocked ones.
    expect(what.some((w) => /Ads/.test(w))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("marketing: internal writes and the report's data sources", () => {
  const WORKSPACE = [
    tool("marketing.campaign.create", "LOW_IMPACT", ["read", "write"]),
    tool("marketing.content.plan", "LOW_IMPACT", ["read", "write"]),
    tool("marketing.content.update", "LOW_IMPACT", ["read", "write"]),
    tool("marketing.campaign.list"),
  ];

  it("reports a workspace write as a write that stays inside JARVIS", async () => {
    const report = await serviceWith(WORKSPACE, []).report("u1");
    for (const id of ["marketing.campaign.create", "marketing.content.plan", "marketing.content.update"]) {
      const c = report.capabilities.find((x) => x.id === id)!;
      expect(c.access, id).toBe("write");
      expect(c.internalWrite, id).toBe(true);
      expect(c.availability, id).toBe("EXECUTABLE");
    }
    const read = report.capabilities.find((x) => x.id === "marketing.campaign.list")!;
    expect(read.access).toBe("read");
    expect(read.internalWrite).toBeUndefined();
  });

  it("does not tell the person a workspace write changes something outside JARVIS", async () => {
    const report = await serviceWith(WORKSPACE, []).report("u1");
    const answer = answerCapabilityQuestion(report, { topic: "create campaign workspace" });
    const item = answer.matches.find((m) => /campaign workspace/i.test(m.name))!;
    expect(item).toBeDefined();
    expect(item.changesSomethingOutsideJarvis).toBe(false);
  });

  it("still treats an external write as outside JARVIS", async () => {
    const external = tool("meta.campaign.pause", "HIGH_IMPACT", ["read", "write"]);
    const meta = integration({ id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED", permissions: [perm("w", undefined, "write", true)] });
    const report = await serviceWith([external], [meta]).report("u1");
    const c = report.capabilities.find((x) => x.id === external.id)!;
    expect(c.availability).toBe("REQUIRES_CONFIRMATION");
    expect(c.internalWrite).toBeUndefined();
    expect(answerCapabilityQuestion(report, { topic: "pause meta campaign" }).matches[0]!.changesSomethingOutsideJarvis).toBe(true);
  });

  const REPORT = [tool("marketing.report.generate"), tool("meta.insights")];

  it("says no advertising figures would be included when no source is connected", async () => {
    const report = await serviceWith(REPORT, [integration({ id: "meta", name: "Meta Ads" }), GOOGLE_NOT_CONNECTED]).report("u1");
    const c = report.capabilities.find((x) => x.id === "marketing.report.generate")!;
    expect(c.availability).toBe("EXECUTABLE"); // saving a report is internal and always works
    expect(c.description).toMatch(/inside JARVIS/);
    expect(c.description).toMatch(/would not include advertising figures/);
    const item = answerCapabilityQuestion(report, { topic: "generate performance report" }).matches[0]!;
    expect(item.what).toMatch(/no advertising source is connected/);
  });

  it("names only the sources that are actually connected", async () => {
    const meta = integration({ id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED" });
    const c = (await serviceWith(REPORT, [meta, GOOGLE_ADS_ONLY]).report("u1")).capabilities.find((x) => x.id === "marketing.report.generate")!;
    expect(c.description).toMatch(/Meta Ads and Google Ads/);

    const metaOnly = (await serviceWith(REPORT, [meta, GOOGLE_NOT_CONNECTED]).report("u1")).capabilities.find((x) => x.id === "marketing.report.generate")!;
    expect(metaOnly.description).toMatch(/Meta Ads only/);
    expect(metaOnly.description).toMatch(/Google Ads would not be included/);
  });

  it("does not claim Google Ads figures when only Gmail was granted", async () => {
    const gmailOnly = integration({ ...GOOGLE_ADS_ONLY, id: "google", permissions: [perm("gmail", "gmail", "read", true), perm("ads", "ads", "read", false)] });
    const c = (await serviceWith(REPORT, [integration({ id: "meta" }), gmailOnly]).report("u1")).capabilities.find((x) => x.id === "marketing.report.generate")!;
    expect(c.description).toMatch(/would not include advertising figures/);
  });
});

const GOOGLE_NOT_CONNECTED = integration({ id: "google", name: "Google", category: "google", configKind: "oauth" });

// ---------------------------------------------------------------------------

describe("discovery keeps identity and says when state was not read", () => {
  it("reads integration state for the caller's own id", async () => {
    const seen: string[] = [];
    await serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY], (id) => seen.push(id)).report("user-from-session");
    expect(seen).toEqual(["user-from-session"]);
  });

  it("ignores a userId a model puts in the tool's parameters", async () => {
    const port = {
      report: vi.fn(async () => serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY]).report("x")),
      forIntegration: vi.fn(),
      connectedIntegrations: vi.fn(),
      permissions: vi.fn(),
    };
    const t = new GetAvailableCapabilitiesTool(port as never);
    await t.execute({ userId: "attacker", topic: "gmail" }, { userId: "session-user" } as never);
    expect(port.report).toHaveBeenCalledWith("session-user");
  });

  it("carries a state-unavailable caveat instead of claiming anything is or is not connected", async () => {
    const report = await serviceWith(GOOGLE_TOOLS, null).report("u1");
    expect(report.stateUnavailable).toBe(true);
    const answer = answerCapabilityQuestion(report, { topic: "gmail" });
    expect(answer.caveat).toMatch(/could not be read/i);
    expect(answer.notConnected).toEqual([]);
    expect(report.capabilities.every((c) => c.availability !== "EXECUTABLE" || c.integration === null)).toBe(true);
  });

  it("does not advertise an unregistered or unreachable tool", async () => {
    const reader: IntegrationStateReader = { listIntegrations: async () => [GOOGLE_ADS_ONLY] };
    const service = new CapabilityService({
      toolRegistry: { getAll: () => [tool("google.accounts"), tool("gmail.listUnread")] },
      integrations: reader,
      allowedToolIds: new Set(["google.accounts"]),
    });
    const ids = (await service.report("u1")).capabilities.filter((c) => c.registered).map((c) => c.id);
    expect(ids).toContain("google.accounts");
    expect(ids).not.toContain("gmail.listUnread");
  });

  it("ranks availability with the one shared order", async () => {
    const report = await serviceWith(GOOGLE_TOOLS, [GOOGLE_ADS_ONLY]).report("u1");
    const { CAPABILITY_AVAILABILITY_ORDER } = await import("@jarvis/core");
    const ranks = report.capabilities.map((c) => CAPABILITY_AVAILABILITY_ORDER.indexOf(c.availability));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  });
});
