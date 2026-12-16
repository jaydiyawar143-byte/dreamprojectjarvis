// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — a switched-off integration, through the REAL
// ToolExecutor with the REAL composed gate.
//
// REAL: `ToolExecutor`, `composeToolAccessGates`, `createIntegrationStateToolGate`,
// `PrismaIntegrationStateRepository` (over a one-model Prisma double that stores
// rows, so a toggle really changes what the next call reads).
// DOUBLES: the provider — each tool's `execute` is a spy, and "reached the
// provider" means exactly "that spy was called" — the approval store, the audit
// sink, and the shared-connection gate (its own tests are elsewhere).
//
// WHAT IS PROVEN HERE: refusal comes before approval lookup and before the
// provider; a missing row keeps the default; corrupt state and a failed read
// refuse; the shared gate answers first; chat, voice and direct calls meet the
// same gate (there is one executor); an approved write is refused if the switch
// is flipped before execution and its approval is left unspent; and
// `integration.enable` still works while the integration is off, repairing a
// corrupt row.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  computeParamsHash,
  integrationDisabledReason,
  integrationStateUnavailableReason,
  type Approval,
  type AuditLogger,
  type IApprovalManager,
  type IPermissionChecker,
  type ITool,
  type Role,
  type ToolAccessGate,
} from "@jarvis/core";
import { PrismaIntegrationStateRepository } from "@jarvis/db";
import { ToolExecutor } from "@jarvis/tools";

import { composeToolAccessGates, createIntegrationStateToolGate } from "../src/services/integrations/integration-state-gate.js";

const KEY = (integration: string) => `integration_state:${integration}`;
const state = (enabled: boolean) => JSON.stringify({ enabled, enabledServices: [], lastSuccessfulSyncAt: null });

/** A `userSetting` model that stores rows, and can be made to fail on read. */
function store() {
  const rows = new Map<string, string>();
  const ctl = { failReads: false };
  const prisma = {
    userSetting: {
      findUnique: vi.fn(async ({ where }: { where: { userId_key: { userId: string; key: string } } }) => {
        if (ctl.failReads) throw new Error("connection to server was lost");
        const { userId, key } = where.userId_key;
        const value = rows.get(`${userId}|${key}`);
        return value === undefined ? null : { userId, key, value };
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { userId_key: { userId: string; key: string } }; create: { value: string }; update: { value: string } }) => {
        const { userId, key } = where.userId_key;
        rows.set(`${userId}|${key}`, rows.has(`${userId}|${key}`) ? update.value : create.value);
        return {};
      }),
    },
  };
  return {
    repo: new PrismaIntegrationStateRepository(prisma as never),
    set: (userId: string, integration: string, value: string) => rows.set(`${userId}|${KEY(integration)}`, value),
    ctl,
  };
}

function spyTool(id: string, over: Partial<ITool> = {}): ITool {
  return {
    id,
    name: id,
    description: id,
    category: "integration",
    risk: "READ_ONLY",
    parameters: [],
    requiresApproval: false,
    requiredPermissions: ["read"],
    version: "1",
    enabled: true,
    execute: vi.fn(async () => ({ success: true, data: { ran: id } })),
    validate: () => true,
    ...over,
  } as ITool;
}

interface ApprovalDouble {
  manager: IApprovalManager;
  rows: Approval[];
}

/** An approval store that remembers what was asked of it. */
function approvalStore(): ApprovalDouble & { calls: { find: number; findAll: number; request: number } } {
  const rows: Approval[] = [];
  const calls = { find: 0, findAll: 0, request: 0 };
  const manager: IApprovalManager = {
    requestApproval: vi.fn(async (req) => {
      calls.request += 1;
      const row = { ...req, id: `apr-${rows.length + 1}`, status: "pending" as const, paramsHash: computeParamsHash(req.params), createdAt: new Date().toISOString() } as unknown as Approval;
      rows.push(row);
      return row;
    }),
    findExistingForTool: vi.fn(async () => {
      calls.find += 1;
      return rows[rows.length - 1] ?? null;
    }),
    findApprovalsForTool: vi.fn(async () => {
      calls.findAll += 1;
      return [...rows];
    }),
  };
  return { manager, rows, calls };
}

const sharedAllowAll: ToolAccessGate = { check: vi.fn(async () => ({ allowed: true as const })) };

function harness(tools: ITool[], shared: ToolAccessGate = sharedAllowAll) {
  const st = store();
  const approvals = approvalStore();
  const audit = { log: vi.fn(async () => {}) } as unknown as AuditLogger;
  const perms: IPermissionChecker = { hasPermission: () => true };
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const gate = composeToolAccessGates([shared, createIntegrationStateToolGate({ reader: st.repo })]);
  const executor = new ToolExecutor({ get: (id) => byId.get(id) }, perms, approvals.manager, audit, { accessGate: gate });
  const run = (toolId: string, over: Record<string, unknown> = {}) =>
    executor.execute({ toolId, params: {}, userId: "user-1", role: "owner" as Role, traceId: "t", ...over });
  return { st, approvals, audit, executor, run, byId };
}

describe("a switched-off integration is refused before approval and before the provider", () => {
  it("refuses a read tool, touching neither the provider nor the approval store", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("user-1", "meta", state(false));

    const result = await h.run("meta.insights");

    expect(result).toMatchObject({ status: "permission_denied", error: integrationDisabledReason("meta") });
    expect(insights.execute).not.toHaveBeenCalled();
    expect(h.approvals.calls).toEqual({ find: 0, findAll: 0, request: 0 });
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ result: "rejected" }));
  });

  it("refuses an approval-gated write without creating an approval for it", async () => {
    const pause = spyTool("meta.campaign.pause", { requiresApproval: true, risk: "EXTERNAL_SIDE_EFFECT", requiredPermissions: ["read", "write"] });
    const h = harness([pause]);
    h.st.set("user-1", "meta", state(false));

    const result = await h.run("meta.campaign.pause", { params: { accountId: "act_1", campaignId: "1" } });

    expect(result.status).toBe("permission_denied");
    expect(pause.execute).not.toHaveBeenCalled();
    expect(h.approvals.calls.request).toBe(0);
    expect(h.approvals.rows).toHaveLength(0);
  });

  it.each([
    ["whatsapp.send", "whatsapp"],
    ["n8n.trigger", "n8n"],
    ["maps.search", "google-maps"],
    ["google.accounts", "google"],
    ["gmail.search", "google"],
    ["mcp.units.convert_length", "mcp"],
    ["automation.library.sync", "n8n"],
  ] as const)("refuses %s when %s is off", async (toolId, integration) => {
    const tool = spyTool(toolId);
    const h = harness([tool]);
    h.st.set("user-1", integration, state(false));
    const result = await h.run(toolId);
    expect(result.status).toBe("permission_denied");
    expect(result.error).toBe(integrationDisabledReason(integration));
    expect(tool.execute).not.toHaveBeenCalled();
  });
});

describe("what is NOT refused", () => {
  it("keeps the default when no state is recorded: an integration is on until switched off", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    expect((await h.run("meta.insights")).status).toBe("completed");
    expect(insights.execute).toHaveBeenCalledTimes(1);
  });

  it("allows a tool whose integration is enabled", async () => {
    const send = spyTool("whatsapp.send");
    const h = harness([send]);
    h.st.set("user-1", "whatsapp", state(true));
    expect((await h.run("whatsapp.send")).status).toBe("completed");
  });

  it("does not let one integration's switch affect another's tools", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("user-1", "whatsapp", state(false));
    expect((await h.run("meta.insights")).status).toBe("completed");
  });

  it("keeps local n8n tools — search, status, inspect, propose, match, drafts — available while n8n is off", async () => {
    const ids = [
      "automation.library.search", "automation.library.status", "automation.library.inspect", "automation.library.allowlist.propose",
      "automation.workflow.match", "automation.draft.create", "automation.draft.revise", "automation.draft.get", "automation.draft.list",
    ];
    const tools = ids.map((id) => spyTool(id));
    const h = harness(tools);
    h.st.set("user-1", "n8n", state(false));
    for (const id of ids) expect((await h.run(id)).status, id).toBe("completed");
    for (const tool of tools) expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it("keeps every integration-management tool available while its integration is off", async () => {
    const ids = ["integration.list", "integration.status", "integration.enable", "integration.disable", "integration.test", "capabilities.list", "self.describe"];
    const tools = ids.map((id) => spyTool(id));
    const h = harness(tools);
    for (const integration of ["meta", "google", "whatsapp", "n8n", "mcp", "google-maps", "omniroute"]) h.st.set("user-1", integration, state(false));
    for (const id of ids) expect((await h.run(id)).status, id).toBe("completed");
  });
});

describe("corrupt state and a failed read refuse", () => {
  it.each(["{broken", "[]", "true", "{}", '{"enabled":"yes"}'])("refuses a corrupt value (%s)", async (stored) => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("user-1", "meta", stored);
    const result = await h.run("meta.insights");
    expect(result).toMatchObject({ status: "permission_denied", error: integrationStateUnavailableReason("meta") });
    expect(insights.execute).not.toHaveBeenCalled();
    expect(h.approvals.calls).toEqual({ find: 0, findAll: 0, request: 0 });
  });

  it("refuses when the database read fails — the failure is not read as 'enabled'", async () => {
    const send = spyTool("whatsapp.send");
    const h = harness([send]);
    h.st.ctl.failReads = true;
    const result = await h.run("whatsapp.send");
    expect(result).toMatchObject({ status: "permission_denied", error: integrationStateUnavailableReason("whatsapp") });
    expect(JSON.stringify(result)).not.toContain("connection to server was lost");
    expect(send.execute).not.toHaveBeenCalled();
  });
});

describe("the shared-connection gate runs first", () => {
  it("answers an outsider with its own sentence, whatever the user's switch says", async () => {
    const sharedRefusal = "Meta Ads is not available to your account.";
    const shared: ToolAccessGate = { check: vi.fn(async () => ({ allowed: false as const, reason: sharedRefusal })) };
    const insights = spyTool("meta.insights");
    const h = harness([insights], shared);
    h.st.set("user-1", "meta", state(false));

    const result = await h.run("meta.insights");

    expect(result.error).toBe(sharedRefusal);
    expect(result.error).not.toBe(integrationDisabledReason("meta"));
    expect(insights.execute).not.toHaveBeenCalled();
  });

  it("is asked with the authenticated user and the registry's tool id", async () => {
    const check = vi.fn(async () => ({ allowed: true as const }));
    const h = harness([spyTool("meta.insights")], { check });
    await h.run("meta.insights", { userId: "user-77" });
    expect(check).toHaveBeenCalledWith({ toolId: "meta.insights", userId: "user-77" });
  });
});

describe("cross-user isolation", () => {
  it("refuses the user who switched it off and serves the one who did not", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("alice", "meta", state(false));
    expect((await h.run("meta.insights", { userId: "alice" })).status).toBe("permission_denied");
    expect((await h.run("meta.insights", { userId: "bob" })).status).toBe("completed");
    expect(insights.execute).toHaveBeenCalledTimes(1);
  });

  it("does not let a corrupt row of one user refuse another", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("alice", "meta", "{broken");
    expect((await h.run("meta.insights", { userId: "alice" })).status).toBe("permission_denied");
    expect((await h.run("meta.insights", { userId: "bob" })).status).toBe("completed");
  });
});

describe("chat, voice and direct calls meet the same gate", () => {
  it("refuses a spoken turn's read of a switched-off integration, as a typed one", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.st.set("user-1", "meta", state(false));
    for (const inputMode of ["voice", "text", undefined] as const) {
      const result = await h.run("meta.insights", inputMode ? { inputMode } : {});
      expect(result.status, String(inputMode)).toBe("permission_denied");
    }
    expect(insights.execute).not.toHaveBeenCalled();
  });

  it("keeps the voice refusal in front of the gate: a spoken sync is refused by speech, switch or no switch", async () => {
    const sync = spyTool("automation.library.sync");
    const h = harness([sync]);
    const spoken = await h.run("automation.library.sync", { inputMode: "voice" });
    expect(spoken.status).toBe("permission_denied");
    expect(spoken.result?.metadata).toMatchObject({ code: expect.any(String) });
    expect(sync.execute).not.toHaveBeenCalled();
  });

  it("does not let the voice mark relax a refusal into a pending approval", async () => {
    const pause = spyTool("meta.campaign.pause", { requiresApproval: true, risk: "EXTERNAL_SIDE_EFFECT", requiredPermissions: ["read", "write"] });
    const h = harness([pause]);
    h.st.set("user-1", "meta", state(false));
    const result = await h.run("meta.campaign.pause", { params: { accountId: "a", campaignId: "1" }, inputMode: "voice" });
    expect(result.status).toBe("permission_denied");
    expect(h.approvals.calls.request).toBe(0);
  });
});

describe("approval and confirmation behave as before", () => {
  const PARAMS = { accountId: "act_1", campaignId: "9" };
  const write = () => spyTool("meta.campaign.pause", { requiresApproval: true, risk: "EXTERNAL_SIDE_EFFECT", requiredPermissions: ["read", "write"] });

  it("still asks for approval while enabled", async () => {
    const pause = write();
    const h = harness([pause]);
    const result = await h.run("meta.campaign.pause", { params: PARAMS });
    expect(result.status).toBe("approval_pending");
    expect(h.approvals.rows).toHaveLength(1);
    expect(pause.execute).not.toHaveBeenCalled();
  });

  it("refuses an approved write when the switch is flipped before it runs, leaving the approval unspent", async () => {
    const pause = write();
    const h = harness([pause]);

    // 1. Proposed and approved while enabled.
    await h.run("meta.campaign.pause", { params: PARAMS });
    const approval = h.approvals.rows[0]!;
    (approval as unknown as { status: string }).status = "approved";
    (approval as unknown as { expiresAt: string }).expiresAt = new Date(Date.now() + 60_000).toISOString();
    (approval as unknown as { toolId: string; userId: string }).toolId = "meta.campaign.pause";
    (approval as unknown as { userId: string }).userId = "user-1";
    const lookupsBefore = { ...h.approvals.calls };

    // 2. The user switches Meta off, THEN confirms.
    h.st.set("user-1", "meta", state(false));
    const refused = await h.run("meta.campaign.pause", { params: PARAMS, approvalId: approval.id });

    expect(refused).toMatchObject({ status: "permission_denied", error: integrationDisabledReason("meta") });
    expect(pause.execute).not.toHaveBeenCalled();
    // The approval store was not even consulted, so nothing was consumed.
    expect(h.approvals.calls).toEqual(lookupsBefore);
    expect((approval as unknown as { status: string }).status).toBe("approved");

    // 3. Switched back on, the same approval is still good and the write runs once.
    h.st.set("user-1", "meta", state(true));
    const ran = await h.run("meta.campaign.pause", { params: PARAMS, approvalId: approval.id });
    expect(ran.status).toBe("completed");
    expect(pause.execute).toHaveBeenCalledTimes(1);
  });
});

describe("integration.enable works while the integration is off, and repairs a corrupt switch", () => {
  /** A stand-in for the real tool: it does what the command service's toggle does — `state.patch`. */
  const enableTool = (h: ReturnType<typeof harness>) =>
    spyTool("integration.enable", {
      requiredPermissions: ["read", "write"],
      execute: vi.fn(async (params: Record<string, unknown>, ctx: { userId: string }) => {
        await h.st.repo.patch(ctx.userId, String(params.integration), { enabled: true });
        return { success: true, data: { enabled: true } };
      }),
    });

  it("re-enables a switched-off integration through the executor, after which its tools run", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    const enable = enableTool(h);
    h.byId.set("integration.enable", enable);
    h.st.set("user-1", "meta", state(false));

    expect((await h.run("meta.insights")).status).toBe("permission_denied");
    expect((await h.run("integration.enable", { params: { integration: "meta" } })).status).toBe("completed");
    expect((await h.run("meta.insights")).status).toBe("completed");
  });

  it("rewrites a corrupt row as valid and enabled, so the integration comes back", async () => {
    const insights = spyTool("meta.insights");
    const h = harness([insights]);
    h.byId.set("integration.enable", enableTool(h));
    h.st.set("user-1", "meta", "{broken");

    expect((await h.run("meta.insights")).status).toBe("permission_denied");
    expect((await h.run("integration.enable", { params: { integration: "meta" } })).status).toBe("completed");
    expect(await h.st.repo.enabledStrict("user-1", "meta")).toBe("enabled");
    expect((await h.run("meta.insights")).status).toBe("completed");
  });
});
