// ---------------------------------------------------------------------------
// UEE Phase 1E — conversational capability discovery.
//
// "Can you create a Meta Ads campaign?" must be answered from what THIS person
// can actually do, not from a description. The real CapabilityService builds
// the report (per-user integration state is the only double), the real
// `capabilities.list` tool answers a focused question from it, and the real
// ToolExecutor runs it — so the tests that matter most, that discovery changes
// nothing and needs no approval, hold on the real path.
//
// Weighted toward what a customer answer must NOT carry: a tool id, an agent,
// a risk level, an origin, an account label, a server setting — or another
// person's connection state.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GetAvailableCapabilitiesTool,
  ToolExecutor,
  ToolRegistry,
  type CapabilityPort,
} from "@jarvis/tools";
import {
  SERVER_SETUP_STEP,
  answerCapabilityQuestion,
  type AuditLogger,
  type CapabilityAnswer,
  type IApprovalManager,
  type IntegrationView,
  type ITool,
  type RiskLevel,
  type ToolContext,
} from "@jarvis/core";
import { CapabilityService } from "../src/services/capabilities/capability-service.js";

// --- fixtures --------------------------------------------------------------

function tool(id: string, risk: RiskLevel, description: string, requiresApproval = false): ITool & { runs: number } {
  const t = {
    id, name: id, description, category: "system", risk, parameters: [], requiresApproval,
    requiredPermissions: ["read"], version: "1.0.0", enabled: true, runs: 0,
    execute: async () => { t.runs += 1; return { success: true }; }, validate: () => true,
  };
  return t as unknown as ITool & { runs: number };
}

const SYSTEM = tool("system.status", "READ_ONLY", "Reports this machine's telemetry. USE THIS for system questions.");
const CAMPAIGNS = tool("meta.campaigns", "READ_ONLY", "List the Meta campaigns in the ad account.");
const CREATE = tool("meta.campaign.create", "EXTERNAL_SIDE_EFFECT", "Create a Meta Ads campaign after you approve it. NEVER call twice.", true);
const PAUSE = tool("meta.campaign.pause", "EXTERNAL_SIDE_EFFECT", "Pause a Meta campaign after you approve it.", true);
const GMAIL = tool("gmail.search", "READ_ONLY", "Search your Gmail messages.");
const TOOLS = [SYSTEM, CAMPAIGNS, CREATE, PAUSE, GMAIL];

function integration(over: Partial<IntegrationView> & { id: string }): IntegrationView {
  return {
    name: over.id, subtitle: "", category: "advertising", configKind: "form",
    connection: "NOT_CONNECTED", health: "NOT_CONNECTED", detail: "Nothing configured.",
    account: null, config: [], configComplete: false, missingConfig: [], permissions: [],
    actions: [], enabledServices: [], usage: null, lastTestedAt: null, lastSuccessfulSyncAt: null,
    lastError: null, effectiveSource: "none", supportedCommands: [], ...over,
  } as IntegrationView;
}

const google = integration({ id: "google", name: "Google", category: "google", configKind: "oauth", detail: "Not connected." });
const meta = (over: Partial<IntegrationView> = {}) =>
  integration({ id: "meta", name: "Meta Ads", ...over });

/** What each person's connection state is. Everything else is the same deployment. */
const STATE: Record<string, IntegrationView[] | null> = {
  "user-connected": [meta({ connection: "CONNECTED", health: "CONNECTED", account: { label: "act_ACCOUNT-OF-CONNECTED-USER" } as never }), google],
  "user-disconnected": [meta(), google],
  "user-no-write": [meta({
    connection: "CONNECTED", health: "CONNECTED", account: { label: "act_ACCOUNT-OF-NO-WRITE-USER" } as never,
    permissions: [{ id: "meta.write", label: "Write", access: "write", granted: false }] as never,
  }), google],
  "user-server-managed": [meta({ configKind: "server-managed", detail: "The server has no Meta credential." }), google],
  "user-unreadable": null,
};

function build(stateFor: (userId: string) => IntegrationView[] | null | Promise<never> = (u) => STATE[u] ?? null) {
  const reportedFor: string[] = [];
  const service = new CapabilityService({
    toolRegistry: { getAll: () => TOOLS },
    integrations: {
      listIntegrations: async (userId: string) => {
        reportedFor.push(userId);
        return (await stateFor(userId)) as IntegrationView[] | null;
      },
    },
    allowedToolIds: () => new Set(TOOLS.map((t) => t.id)),
  });
  const reports = vi.fn((userId: string) => service.report(userId));
  const port: CapabilityPort = {
    report: reports,
    forIntegration: (u, i) => service.forIntegration(u, i),
    connectedIntegrations: (u) => service.connectedIntegrations(u),
    permissions: (u) => service.permissions(u),
  };
  const discovery = new GetAvailableCapabilitiesTool(port);
  return { service, port, discovery, reports, reportedFor };
}

const ctx = (userId: string): ToolContext => ({ userId, role: "member", traceId: "t-1" } as unknown as ToolContext);

async function ask(
  userId: string,
  params: Record<string, unknown>,
  h = build()
): Promise<CapabilityAnswer> {
  const result = await h.discovery.execute(params, ctx(userId));
  if (!result.success) throw new Error(`failed: ${result.error}`);
  return result.data as CapabilityAnswer;
}

const names = (a: CapabilityAnswer) => a.matches.map((m) => m.name);

// --- discovery for the authenticated user ----------------------------------

describe("a specific question is answered from this person's own report", () => {
  it("says a Meta campaign can be created, after approval, when Meta is connected", async () => {
    const a = await ask("user-connected", { topic: "Can you create a Meta Ads campaign?" });
    expect(names(a)).toEqual(["Create a Meta campaign"]);
    expect(a.matches[0]).toMatchObject({
      status: "needs_approval",
      changesSomethingOutsideJarvis: true,
      integration: { name: "Meta Ads", connection: "CONNECTED" },
    });
    expect(a.matches[0]).not.toHaveProperty("blockedBy");
  });

  it("says it is not available, and why, when Meta is not connected — and gives the next step", async () => {
    const a = await ask("user-disconnected", { topic: "create a Meta Ads campaign" });
    expect(a.matches[0]).toMatchObject({
      name: "Create a Meta campaign",
      status: "unavailable",
      blockedBy: "not_connected",
      integration: { name: "Meta Ads", connection: "NOT_CONNECTED" },
    });
    expect(a.matches[0]!.nextStep).toEqual(expect.stringContaining("Meta Ads"));
    expect(a.notConnected.map((n) => n.name)).toContain("Meta Ads");
  });

  it("tells a missing PERMISSION apart from a missing CONNECTION", async () => {
    const noWrite = await ask("user-no-write", { topic: "create a Meta Ads campaign" });
    expect(noWrite.matches[0]).toMatchObject({ status: "unavailable", blockedBy: "permission_missing", integration: { connection: "CONNECTED" } });
    const disconnected = await ask("user-disconnected", { topic: "create a Meta Ads campaign" });
    expect(disconnected.matches[0]).toMatchObject({ blockedBy: "not_connected" });
    expect(noWrite.matches[0]!.blockedBy).not.toBe(disconnected.matches[0]!.blockedBy);
  });

  it("does not call something ready because its tool is registered", async () => {
    // The tool exists in every case above; only the person's state decides.
    const a = await ask("user-disconnected", { status: "ready" });
    expect(names(a)).not.toContain("Create a Meta campaign");
    expect(names(a)).not.toContain("List Meta campaigns");
    expect(names(a)).toContain("This machine's telemetry"); // ungated: genuinely ready
  });

  it("reports a planned capability as planned, never as something connecting will enable", async () => {
    const a = await ask("user-connected", { topic: "What do I need to connect before using Google Sheets?" });
    expect(a.matches).toHaveLength(1);
    expect(a.matches[0]).toMatchObject({ name: "Google Sheets", status: "planned", blockedBy: "not_built" });
    expect(a.matches[0]!.why).toMatch(/no client/i);
    expect(a.matches[0]).not.toHaveProperty("nextStep");
  });

  it("lists exactly the approval-required items for 'which need my approval'", async () => {
    const a = await ask("user-connected", { status: "needs_approval" });
    expect(names(a).sort()).toEqual(["Create a Meta campaign", "Pause a Meta campaign"]);
    expect(a.matches.every((m) => m.status === "needs_approval" && m.changesSomethingOutsideJarvis)).toBe(true);
  });
});

// --- counts -----------------------------------------------------------------

describe("counts keep the four states apart and are the person's own", () => {
  it("never double-counts approval-required items, and usable keeps its meaning", async () => {
    const connected = await ask("user-connected", { status: "ready" });
    const { counts } = connected;
    expect(counts.needsApproval).toBe(2);
    expect(counts.usable).toBe(counts.ready + counts.needsApproval);
    expect(counts.total).toBe(counts.ready + counts.needsApproval + counts.unavailable + counts.planned);
    // The ready list excludes the approval ones; they are counted once, in needsApproval.
    expect(names(connected)).not.toContain("Create a Meta campaign");
    expect(counts.ready).toBe(connected.matchCount);
  });

  it("differs by person: the same deployment reports each one's own state", async () => {
    const a = await ask("user-connected", {});
    const b = await ask("user-disconnected", {});
    expect(a.counts.needsApproval).toBe(2);
    expect(b.counts.needsApproval).toBe(0);
    expect(a.counts.usable).toBeGreaterThan(b.counts.usable);
  });
});

// --- isolation --------------------------------------------------------------

describe("tenant and user isolation", () => {
  it("reads the session's own user only; a user or tenant named in the arguments decides nothing", async () => {
    const h = build();
    const crafted = await h.discovery.execute(
      { topic: "create a Meta Ads campaign", userId: "user-connected", tenantId: "org-other", organizationId: "org-other", user: "user-connected" },
      ctx("user-disconnected")
    );
    expect(crafted.success).toBe(true);
    expect(h.reports).toHaveBeenCalledTimes(1);
    expect(h.reports).toHaveBeenCalledWith("user-disconnected");
    expect(h.reportedFor).toEqual(["user-disconnected"]);
    expect((crafted.data as CapabilityAnswer).matches[0]).toMatchObject({ status: "unavailable", blockedBy: "not_connected" });
  });

  it("never carries another person's account label or connection state", async () => {
    const h = build();
    const a = JSON.stringify(await ask("user-connected", {}, h));
    const b = JSON.stringify(await ask("user-disconnected", {}, h));
    const c = JSON.stringify(await ask("user-no-write", {}, h));
    for (const text of [a, b, c]) {
      expect(text).not.toContain("ACCOUNT-OF-");
      expect(text).not.toContain("act_");
    }
    // One person's answer is not built from another's report.
    expect(h.reportedFor).toEqual(["user-connected", "user-disconnected", "user-no-write"]);
    expect(b).not.toContain('"CONNECTED"'); // user-disconnected has nothing connected
  });
});

// --- what a customer answer must not carry -----------------------------------

describe("nothing internal reaches the answer", () => {
  it("carries no tool id, agent, risk, origin, kind, audit or rejected-id field, and no registry-looking name", async () => {
    const h = build();
    const texts: string[] = [];
    for (const user of ["user-connected", "user-disconnected", "user-no-write", "user-server-managed"]) {
      texts.push(JSON.stringify(await ask(user, {}, h)), JSON.stringify(await ask(user, { topic: "campaign" }, h)));
    }
    const all = texts.join("\n");
    for (const forbidden of TOOLS.map((t) => t.id)) expect(all).not.toContain(forbidden);
    for (const key of ['"toolId"', '"agents"', '"agentId"', '"risk"', '"origin"', '"kind"', '"rejected"', '"audit"', '"tenantId"', '"organizationId"', '"userId"']) {
      expect(all).not.toContain(key);
    }
    expect(all).not.toMatch(/\b[a-z]+\.[a-z]+(\.[A-Za-z]+)+\b/); // no dotted registry id anywhere
  });

  it("drops a description written for a model, and keeps a clean one", async () => {
    const a = await ask("user-connected", { topic: "machine telemetry" });
    const telemetry = a.matches.find((m) => m.name === "This machine's telemetry");
    expect(telemetry).toBeDefined();
    // "Reports this machine's telemetry. USE THIS for system questions." — the first sentence only.
    expect(telemetry!.what).toBe("Reports this machine's telemetry.");
    expect(JSON.stringify(a)).not.toContain("USE THIS");
    const create = (await ask("user-connected", { topic: "create a Meta Ads campaign" })).matches[0]!;
    expect(create.what).toBe("Create a Meta Ads campaign after you approve it.");
  });

  it("replaces a setup step that only the server can do, and names no setting", async () => {
    const a = await ask("user-server-managed", { topic: "create a Meta Ads campaign" });
    const item = a.matches[0]!;
    expect(item.status).toBe("unavailable");
    expect(item.nextStep).toBe(SERVER_SETUP_STEP);
    expect(item.why).toBe("Meta Ads has not been set up on this server yet.");
    const text = JSON.stringify(a);
    // Neither a server setting's name nor the provider's own words about the server.
    expect(text).not.toMatch(/environment|\.env|restart|no Meta credential/i);
    expect(text).not.toMatch(/\b[A-Z][A-Z0-9]+_(KEY|SECRET|TOKEN|ID|URL)\b/);
  });
});

// --- discovery changes nothing ----------------------------------------------

describe("discovery executes nothing", () => {
  function executorFor(h: ReturnType<typeof build>) {
    const registry = new ToolRegistry();
    registry.register(h.discovery);
    for (const t of TOOLS) registry.register(t as never);
    const approvals = { requestApproval: vi.fn(), findApprovalsForTool: vi.fn().mockResolvedValue([]) };
    const audit = { log: vi.fn() };
    const executor = new ToolExecutor(
      registry,
      { hasPermission: () => true },
      approvals as unknown as IApprovalManager,
      audit as unknown as AuditLogger
    );
    return { executor, approvals };
  }

  it("runs capabilities.list through the real executor with no approval, and runs no capability it describes", async () => {
    const h = build();
    const { executor, approvals } = executorFor(h);
    const out = await executor.execute({
      toolId: "capabilities.list", params: { topic: "create a Meta Ads campaign" }, userId: "user-connected", role: "member", traceId: "t",
    });
    expect(out.status).toBe("completed");
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    for (const t of TOOLS) expect(t.runs, t.id).toBe(0);
    expect((out.result?.data as CapabilityAnswer).matches[0]).toMatchObject({ status: "needs_approval" });
    expect(h.discovery.risk).toBe("READ_ONLY");
    expect(h.discovery.requiresApproval).toBe(false);
  });

  it("is read-only by declaration, and a question about a write never calls the write", async () => {
    const h = build();
    await ask("user-connected", { topic: "pause a Meta campaign" }, h);
    await ask("user-connected", { status: "needs_approval" }, h);
    expect(PAUSE.runs).toBe(0);
    expect(CREATE.runs).toBe(0);
  });
});

// --- when the data is not there ---------------------------------------------

describe("when capability data is unavailable", () => {
  it("fails with one fixed sentence and none of the error", async () => {
    const h = build(() => { throw new Error("db down: SECRET-INTERNAL-DETAIL"); });
    const result = await h.discovery.execute({ topic: "create a Meta Ads campaign" }, ctx("user-connected"));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/could not be read/i);
    expect(JSON.stringify(result)).not.toContain("SECRET-INTERNAL-DETAIL");
  });

  it("says so when the person's connection state could not be read, instead of implying it was checked", async () => {
    const a = await ask("user-unreadable", { topic: "create a Meta Ads campaign" });
    expect(a.caveat).toMatch(/could not be read/i);
    expect(a.matches.every((m) => m.status !== "ready" && m.status !== "needs_approval")).toBe(true);
    // Nothing is claimed about a connection that was never read.
    expect(a.notConnected).toEqual([]);
    expect(a.matches[0]!.integration).toEqual({ name: "Meta Ads", connection: "NOT_CHECKED" });
    // And when it WAS read, there is no caveat.
    expect((await ask("user-connected", { topic: "create a Meta Ads campaign" })).caveat).toBeNull();
  });

  it("finds nothing rather than guessing, and rejects an unknown status", async () => {
    const none = await ask("user-connected", { topic: "teleport a spaceship" });
    expect(none.matches).toEqual([]);
    expect(none.matchCount).toBe(0);
    const h = build();
    const bad = await h.discovery.execute({ status: "everything" }, ctx("user-connected"));
    expect(bad.success).toBe(false);
  });

  it("keeps the general briefing exactly as it was when no topic or status is given", async () => {
    const h = build();
    const result = await h.discovery.execute({}, ctx("user-connected"));
    expect(result.success).toBe(true);
    expect(Object.keys(result.data as object)).toEqual(
      expect.arrayContaining(["intro", "whatICanDo", "tryAsking", "howApprovalWorks", "notAvailableYet", "plannedNotBuilt", "counts"])
    );
    expect(result.data).not.toHaveProperty("matches");
  });
});

// --- the chat is told to answer from the data --------------------------------

describe("the chat is pointed at the tool for a specific question", () => {
  const SOURCE = readFileSync(join(process.cwd(), "src/services/container.ts"), "utf-8");

  it("tells the general assistant to call capabilities.list with a topic or status and answer only from the matches", () => {
    expect(SOURCE).toMatch(/A QUESTION ABOUT ONE THING YOU CAN DO/);
    expect(SOURCE).toMatch(/capabilities\.list` with `topic`/);
    expect(SOURCE).toMatch(/answer ONLY from the `matches`/);
    expect(SOURCE).toMatch(/Never invent a tool, an integration, a permission or a setup step/);
  });

  it("tells the Meta Ads agent that a 'can you' question is not a request, so no write tool is called", () => {
    expect(SOURCE).toMatch(/A QUESTION ABOUT WHAT YOU CAN DO IS NOT A REQUEST TO DO IT/);
    expect(SOURCE).toMatch(/Do NOT call a write tool for them/);
  });

  it("keeps the original rule against reading out counts in the general briefing", () => {
    expect(SOURCE).toMatch(/NEVER say how many capabilities you have/i);
  });
});

// --- the pure function, without the tool --------------------------------------

describe("answerCapabilityQuestion", () => {
  it("is deterministic and does not mutate the report", async () => {
    const report = await build().service.report("user-connected");
    const before = JSON.stringify(report);
    const one = answerCapabilityQuestion(report, { topic: "campaign", status: null });
    const two = answerCapabilityQuestion(report, { topic: "campaign", status: null });
    expect(two).toEqual(one);
    expect(JSON.stringify(report)).toBe(before);
  });

  it("never shows a registry id as a name, nor a description whose first sentence is aimed at a model", () => {
    const report = {
      summary: { total: 1, executable: 1, requiresConfirmation: 0, unavailable: 0, planned: 0 },
      capabilities: [{
        id: "billing.exportInvoices", label: "billing.exportInvoices", description: "USE THIS for every invoice question. Exports invoices.",
        group: "system", integration: null, registered: true, availability: "EXECUTABLE", access: "read", reason: null, requiredAction: null,
      }],
      integrations: [], general: [],
    } as never;
    const a = answerCapabilityQuestion(report, { status: "ready" });
    expect(a.matches).toHaveLength(1);
    expect(a.matches[0]!.name).toBe("Billing export Invoices");
    expect(a.matches[0]).not.toHaveProperty("what");
    expect(JSON.stringify(a)).not.toContain("billing.exportInvoices");
  });

  it("caps the list and says how many matched", async () => {
    const report = await build().service.report("user-connected");
    const all = answerCapabilityQuestion(report, {});
    expect(all.matches.length).toBeLessThanOrEqual(10);
    expect(all.matchCount).toBe(report.capabilities.length);
  });
});
