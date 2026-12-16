// ---------------------------------------------------------------------------
// A3 round 5 — the approval card's Confirm is the ONLY thing that can start an
// n8n workflow. Every other route is driven here as far as it goes, with the
// strongest thing it could hold (an approval already marked approved), and
// what is counted is what the n8n transport was asked to send.
//
// Real ToolExecutor, n8n tool, PendingActionService, pending-action router,
// approvals router, TaskExecutionService, scheduler and integration command
// service. Approvals, runs, tasks and the transport are in memory. No network,
// no database.
// ---------------------------------------------------------------------------

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { PendingActionService, schedulableToolIds } from "@jarvis/agents";
import {
  MCP_MANIFEST,
  computeParamsHash,
  n8nApprovalBinding,
  type Approval,
  type ApprovalConsumptionInput,
  type ToolContext,
  type ToolResult,
} from "@jarvis/core";
import { ApprovalService, AuditLogger, PermissionService } from "@jarvis/security";
import {
  BaseTool,
  InMemoryN8nRepository,
  MemoryExecutionJournal,
  MockN8nProvider,
  N8nTriggerWorkflowTool,
  ToolExecutor,
  ToolRegistry,
  mockKeyDeriver,
  runWithCardConfirmation,
} from "@jarvis/tools";
import { createApprovalsRouter } from "../src/routes/approvals.js";
import { createPendingActionsRouter } from "../src/routes/pending-actions.js";
import { IntegrationCommandService } from "../src/services/integrations/command-service.js";
import { TaskExecutionService } from "../src/services/tasks/task-execution-service.js";
import { TaskSchedulerService } from "../src/services/tasks/task-scheduler-service.js";

const ROW = {
  id: "wf-1", userId: "alice", name: "Delete old invoices", webhookPath: "secret-path-abc", isActive: true, createdAt: new Date(),
  tenantId: "org-1", instanceKey: "0123456789abcdef0123456789abcdef", libraryVersionId: "v7",
};
const PARAMS = { workflowId: "wf-1" };

/** Stands for the unrelated writes: same approval gate, nothing outside. */
class OtherWrite extends BaseTool {
  runs = 0;
  constructor(id: string) {
    super(id, id, "d", "integration", [], true, ["read", "write"], "EXTERNAL_SIDE_EFFECT", "1.0.0", true);
  }
  async execute(): Promise<ToolResult> { this.runs++; return this.success({ sent: true }); }
}
const OTHERS = ["gmail.send", "meta.campaign.pause", "whatsapp.send"];

function approvalStore() {
  const rows: Approval[] = [];
  const live = (a: Approval) => new Date(a.expiresAt) > new Date();
  const mine = (id: string, userId: string) => rows.find((a) => a.id === id && a.userId === userId) ?? null;
  const waiting = (c: string, u: string) => rows.filter((a) => a.status === "pending" && live(a) && a.conversationId === c && a.userId === u);
  return {
    rows,
    create: async (data: Omit<Approval, "id" | "status" | "createdAt">) => {
      const approval: Approval = {
        ...data, id: `capproval000000000000000${rows.length + 1}`, status: "pending", createdAt: new Date().toISOString(),
        paramsHash: data.paramsHash ?? computeParamsHash(data.params),
        ...(data.toolId === "n8n.trigger" ? { binding: n8nApprovalBinding(ROW) } : {}),
      };
      rows.push(approval);
      return approval;
    },
    findById: async (id: string) => rows.find((a) => a.id === id) ?? null,
    findByIdForUser: async (id: string, userId: string) => mine(id, userId),
    findByIdForDecider: async (id: string, userId: string) => {
      const approval = mine(id, userId);
      return approval ? { approval, readerIs: "requester" as const, requesterName: null } : null;
    },
    findPendingByConversationId: async (c: string, u: string) => waiting(c, u).at(-1) ?? null,
    findWaitingN8n: async (c: string, u: string) => waiting(c, u).filter((a) => a.toolId === "n8n.trigger").at(-1) ?? null,
    countWaitingN8n: async (c: string, u: string) => waiting(c, u).filter((a) => a.toolId === "n8n.trigger").length,
    findExistingForTool: async () => null,
    listByUser: async (userId: string) => ({ items: rows.filter((a) => a.userId === userId).reverse(), total: rows.length }),
    decideApproval: async (id: string, userId: string, decision: "approve" | "reject") => {
      const found = mine(id, userId);
      if (!found) return { outcome: "not_found" };
      if (found.status !== "pending" || !live(found)) return { outcome: "conflict", currentState: found.status.toUpperCase() };
      found.status = decision === "approve" ? "approved" : "rejected";
      return { outcome: found.status, approval: found };
    },
    consumeForExecution: async (input: ApprovalConsumptionInput) => {
      const found = mine(input.approvalId, input.userId);
      if (!found || found.status !== "approved" || !live(found) || found.paramsHash !== input.paramsHash) return { ok: false as const, reason: "not approved" };
      found.status = "consumed";
      return { ok: true as const };
    },
    updateStatus: async () => null,
    updateParams: async () => null,
  };
}

const servers: Array<{ close(): void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

function world() {
  const approvals = approvalStore();
  const repo = new InMemoryN8nRepository();
  repo.workflows = [{ ...ROW }, { ...ROW, id: "wf-2", name: "Wire supplier funds", webhookPath: "other" }];
  const provider = new MockN8nProvider();
  const tool = new N8nTriggerWorkflowTool(provider, repo, mockKeyDeriver, undefined, undefined, undefined, {
    approvals: approvals as never,
    journal: new MemoryExecutionJournal(),
  });
  const tools = new ToolRegistry();
  tools.register(tool);
  const others = OTHERS.map((id) => new OtherWrite(id));
  others.forEach((t) => tools.register(t));
  const audit = new AuditLogger({ create: async (e) => ({ ...e, id: "a", timestamp: new Date() }) as never, query: async () => [] });
  const executor = new ToolExecutor(tools, new PermissionService(), new ApprovalService(approvals as never), audit);
  const pendingActionService = new PendingActionService({ approvalRepo: approvals as never, toolRegistry: tools });
  const tokenService = { verifyAccessToken: (t: string) => (t ? { userId: t, role: "owner", email: `${t}@test.local` } : null) } as never;

  const app = express();
  app.use(express.json());
  app.use("/pending-actions", createPendingActionsRouter({ tokenService, pendingActionService, executor, toolRegistry: tools, googleWrites: null } as never));
  app.use(
    "/approvals",
    createApprovalsRouter({ tokenService, auditLogger: audit, approvalRepo: approvals, toolRegistry: tools, executionJournal: { findLatestByApprovalId: () => null }, lifecycle: { isShuttingDown: () => false } } as never)
  );
  const server = app.listen(0);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(path: string, body: unknown = {}, user = "alice") {
    const response = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${user}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    let json: any = {};
    try { json = JSON.parse(text); } catch { /* an unknown path answers with HTML */ }
    return { status: response.status, body: json };
  }

  const propose = (toolId = "n8n.trigger", params: Record<string, unknown> = PARAMS, conversationId = "conv-1") =>
    pendingActionService.createPendingAction({ conversationId, userId: "alice", toolId, action: toolId, params, riskLevel: "EXTERNAL_SIDE_EFFECT" });
  const click = (id: string, body: Record<string, unknown> = { conversationId: "conv-1" }, user = "alice") => post(`/pending-actions/${id}/confirm`, body, user);
  const direct = (over: Record<string, unknown> = {}) =>
    executor.execute({ toolId: "n8n.trigger", params: PARAMS, userId: "alice", role: "owner", traceId: "00000000-0000-4000-8000-0000000000a5", ...over });
  /** As if approved on the Approvals page before this change, or by any store write. */
  const markApproved = () => { for (const a of approvals.rows) a.status = "approved"; };
  const sent = () => provider.triggered.length;
  return { approvals, repo, provider, tool, tools, others, executor, pendingActionService, post, propose, click, direct, markApproved, sent };
}

describe("the card's Confirm", () => {
  it("1 — with the server's id, starts the execution itself, in that request", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    expect(w.sent()).toBe(0);
    const reply = await w.click(pendingAction.approvalId);
    expect(reply.status).toBe(200);
    expect(w.sent()).toBe(1);
    expect(reply.body.data.executionResult.status).toBe("completed");
    expect(reply.body.data.executionState).toBe("pending");
    expect(w.approvals.rows[0]!.status).toBe("consumed");
  });

  it("2 — runs the workflow the approval names, whatever the request body says", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    await w.click(pendingAction.approvalId, { conversationId: "conv-1", params: { workflowId: "wf-2" }, workflowId: "wf-2", payload: { x: 1 } });
    expect(w.provider.triggered.map((t) => [t.webhookPath, t.payload])).toEqual([["secret-path-abc", {}]]);
  });

  it("2 — a waiting run cannot be re-pointed at another workflow", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    const reply = await w.post(`/pending-actions/${pendingAction.approvalId}/modify`, { conversationId: "conv-1", params: { workflowId: "wf-2" } });
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(w.approvals.rows).toHaveLength(1);
    expect(w.approvals.rows[0]!.params).toEqual(PARAMS);
  });

  it("11 — a missing, invalid, stale or foreign id fails closed", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    const id = pendingAction.approvalId;
    expect((await w.post("/pending-actions/confirm", { conversationId: "conv-1" })).status).toBe(404);
    expect((await w.click("ap-999")).status).toBe(409);
    expect((await w.click(id, {})).status).toBe(400);
    expect((await w.click(id, { conversationId: "conv-2" })).status).toBe(404);
    expect((await w.click(id, { conversationId: "conv-1" }, "mallory")).status).toBe(404);
    w.approvals.rows[0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    expect((await w.click(id)).status).toBe(404);
    expect(w.sent()).toBe(0);
  });

  it("11 — a workflow moved to another organization is not run", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    w.repo.workflows = [{ ...ROW, tenantId: "org-2" }];
    await w.click(pendingAction.approvalId);
    expect(w.sent()).toBe(0);
  });

  it("12 — many confirmations at once execute at most once", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    const replies = await Promise.all(Array.from({ length: 10 }, () => w.click(pendingAction.approvalId)));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(w.sent()).toBe(1);
  });

  it("13 — a consumed approval cannot be replayed, by the card or any other way", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    await w.click(pendingAction.approvalId);
    expect((await w.click(pendingAction.approvalId)).status).toBe(404);
    expect((await w.direct({ approvalId: pendingAction.approvalId })).status).not.toBe("completed");
    expect(w.sent()).toBe(1);
  });

  it("10 — an attempt that never left is not retried by anything; a new card is needed", async () => {
    const w = world();
    const failing = new MockN8nProvider({ throwBeforeSend: Object.assign(new Error("x"), { classified: { code: "NETWORK_ERROR", sideEffectPossible: false } }) });
    (w.tool as unknown as { provider: MockN8nProvider }).provider = failing;
    const { pendingAction } = await w.propose();
    await w.click(pendingAction.approvalId);
    (w.tool as unknown as { provider: MockN8nProvider }).provider = w.provider;

    expect((await w.click(pendingAction.approvalId)).status).toBe(404);
    await w.direct({ approvalId: pendingAction.approvalId });
    await w.direct();
    expect(w.sent()).toBe(0);

    const again = await w.propose("n8n.trigger", PARAMS, "conv-1");
    await w.click(again.pendingAction.approvalId);
    expect(w.sent()).toBe(1);
  });

  it("10 — one confirmation cannot send twice within itself", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    w.markApproved();
    const context = { userId: "alice", approvalId: pendingAction.approvalId } as ToolContext;
    await runWithCardConfirmation({ approvalId: pendingAction.approvalId, userId: "alice" }, async () => {
      await w.tool.execute(PARAMS, context);
      w.repo.executions.length = 0; // even if the run record were gone
      w.markApproved(); // and the approval open again
      const second = await w.tool.execute(PARAMS, context);
      expect(second.success).toBe(false);
    });
    expect(w.sent()).toBe(1);
  });
});

describe("every other route is refused", () => {
  it("3 — approving on the Approvals page is refused, so it authorizes nothing later", async () => {
    const w = world();
    await w.direct(); // what a task run used to leave behind
    const { pendingAction } = await w.propose();
    for (const approval of w.approvals.rows) {
      const reply = await w.post(`/approvals/${approval.id}/approve`);
      expect(reply.status).toBe(409);
      expect(reply.body.error.code).toBe("APPROVAL_CARD_ONLY");
      expect(approval.status).toBe("pending");
    }
    expect(w.sent()).toBe(0);
    // The card still works: nothing was spent or moved.
    await w.click(pendingAction.approvalId);
    expect(w.sent()).toBe(1);
  });

  it("3 and 6 — an already approved approval gives a direct execution nothing", async () => {
    const w = world();
    await w.direct();
    w.markApproved();
    const result = await w.direct();
    expect(result.status).not.toBe("completed");
    expect(JSON.stringify(result)).toContain("only from the Confirm button");
    expect(w.sent()).toBe(0);
    expect(w.approvals.rows[0]!.status).toBe("approved"); // unspent
  });

  it("6 — neither a conversation id, an approval id nor a direct tool call stands in for the card", async () => {
    const w = world();
    const { pendingAction } = await w.propose();
    w.markApproved();
    for (const over of [{ approvalId: pendingAction.approvalId }, { approvalId: pendingAction.approvalId, conversationId: "conv-1" }, { conversationId: "conv-1" }]) {
      expect((await w.direct(over)).status).not.toBe("completed");
    }
    expect((await w.tool.execute(PARAMS, { userId: "alice", approvalId: pendingAction.approvalId } as ToolContext)).success).toBe(false);
    // A confirmation of another approval, or another account's, is not this one's.
    for (const grant of [{ approvalId: "ap-999", userId: "alice" }, { approvalId: pendingAction.approvalId, userId: "mallory" }]) {
      await runWithCardConfirmation(grant, () => w.direct({ approvalId: pendingAction.approvalId }));
    }
    expect(w.sent()).toBe(0);
  });

  it("3 and 4 — Tasks Run refuses the tool before anything is claimed or executed", async () => {
    const w = world();
    await w.direct();
    w.markApproved();
    const claimed: string[] = [];
    const tasks = {
      getTask: async () => ({ ok: true, task: { id: "t1", userId: "alice", status: "PENDING" } }),
      startTask: async () => { claimed.push("t1"); return { ok: true }; },
    };
    const service = new TaskExecutionService({ tasks: tasks as never, executor: w.executor, allowedToolIds: schedulableToolIds() });
    const outcome = await service.executeTask("alice", "t1", { toolId: "n8n.trigger", params: PARAMS, role: "owner" as never });
    expect(outcome).toMatchObject({ ok: false, refusal: "TOOL_NOT_ALLOWED" });
    expect([claimed.length, w.sent()]).toEqual([0, 0]);
    expect(schedulableToolIds().has("n8n.trigger")).toBe(false);
  });

  it("5 — the integration action is refused before the executor", async () => {
    const executed: string[] = [];
    const service = new IntegrationCommandService({
      credentials: { read: async () => null, write: async () => undefined, remove: async () => undefined },
      state: { get: async () => ({ enabled: true, enabledServices: [], lastSuccessfulSyncAt: null }), patch: async () => ({}) as never, clear: async () => undefined },
      audit: { log: async () => undefined, query: async () => [] } as never,
      rateLimiter: { check: async (_u: string, _b: string, limit: number) => ({ allowed: true, currentCount: 0, limit }) },
      googleConnections: null,
      oauthStates: null,
      googleConfig: () => null,
      mapsUsage: async () => null,
    } as never);
    service.setExecutor({ execute: async (r) => { executed.push(r.toolId); return {} as never; } });
    const result = await service.execute(
      { command: "executeAction", integration: "n8n", actionId: "n8n.trigger", actionParams: PARAMS },
      { userId: "alice", role: "owner", source: "api" } as never
    );
    expect((result as { ok?: boolean; success?: boolean }).ok ?? (result as { success?: boolean }).success).toBe(false);
    expect(JSON.stringify(result)).toContain("only from the Confirm button");
    expect(executed).toEqual([]);
  });

  it("8 — no MCP tool reaches n8n workflows, and nothing invokes the n8n MCP connector", () => {
    expect(JSON.stringify(MCP_MANIFEST)).not.toMatch(/n8n|workflow|webhook/i);
    const callers = sources().filter(([file, code]) => /\.invokeTool\(/.test(code) && !file.endsWith("mcp-connector.ts"));
    expect(callers.map(([file]) => file)).toEqual([]);
  });

  it("8 — only the card route can open a card confirmation, and only the tool sends", () => {
    const opens = sources().filter(([file, code]) => code.includes("runWithCardConfirmation") && !/n8n-card-confirmation\.ts$|tools[\\/]src[\\/]index\.ts$/.test(file));
    expect(opens.map(([file]) => file.replaceAll("\\", "/").replace(/^.*?(apps|packages)\//, "$1/"))).toEqual(["apps/api/src/routes/pending-actions.ts"]);
    const sends = sources().filter(([, code]) => /\.triggerWorkflow\(/.test(code));
    expect(sends.map(([file]) => file.split(/[\\/]/).at(-1))).toEqual(["n8n-tools.ts"]);
  });

  it("9 — a scheduled run triggers nothing", async () => {
    const w = world();
    await w.direct();
    w.markApproved();
    const failed: string[] = [];
    const scheduler = new TaskSchedulerService({
      tasks: { findDueScheduled: async () => [{ id: "t1", userId: "alice", title: "x", description: null, scheduledAt: new Date(0) }], claimSchedule: async () => true } as never,
      taskService: { getTask: async () => ({ ok: false }), announce: () => undefined, startTask: async () => ({ ok: true }), failTask: async (_u: string, _t: string, r: string) => { failed.push(r); } } as never,
      planner: { planTask: async () => ({ executable: true, toolId: "n8n.trigger", params: PARAMS, reason: "r" }) } as never,
      execution: new TaskExecutionService({ tasks: {} as never, executor: w.executor, allowedToolIds: schedulableToolIds() }),
    });
    expect((await scheduler.runDue())[0]).toMatchObject({ outcome: "execution_refused" });
    expect(w.sent()).toBe(0);
  });
});

describe("14 and 15 — other approvals work as before", () => {
  it.each(OTHERS)("%s: approved on the Approvals page, then run by asking again", async (toolId) => {
    const w = world();
    const run = () => w.executor.execute({ toolId, params: {}, userId: "alice", role: "owner", traceId: "00000000-0000-4000-8000-0000000000a6" });
    expect((await run()).status).toBe("approval_pending");
    expect((await w.post(`/approvals/${w.approvals.rows[0]!.id}/approve`)).status).toBe(200);
    expect((await run()).status).toBe("completed");
    expect(w.others.find((t) => t.id === toolId)!.runs).toBe(1);
  });

  it.each(OTHERS)("%s: confirmed from its chat card", async (toolId) => {
    const w = world();
    const { pendingAction } = await w.propose(toolId, {});
    expect((await w.click(pendingAction.approvalId)).status).toBe(200);
    expect(w.others.find((t) => t.id === toolId)!.runs).toBe(1);
  });

  it("keeps the other automation task tools", () => {
    expect(schedulableToolIds().has("n8n.workflows.list")).toBe(true);
    expect(schedulableToolIds().size).toBeGreaterThan(20);
  });
});

/** Every non-test source file of the API and the packages: [path, text]. */
function sources(): Array<[string, string]> {
  const root = join(process.cwd(), "..", "..");
  const out: Array<[string, string]> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "node_modules" && name !== "dist") walk(path);
      } else if (/\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name)) {
        out.push([path, readFileSync(path, "utf8")]);
      }
    }
  };
  walk(join(root, "apps", "api", "src"));
  for (const pkg of readdirSync(join(root, "packages"))) {
    const src = join(root, "packages", pkg, "src");
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      /* a package without sources */
    }
  }
  return out;
}
