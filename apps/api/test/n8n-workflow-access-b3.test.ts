// ---------------------------------------------------------------------------
// n8n Phase B.3 — owner self-service, member requests, review, revocation, and
// what they mean for a run.
//
// The real access reader and role table, access service and router, access
// tools, gate, executor, approval service, trigger tool, run guard, transport
// and Automation Library service. The database, the instance (a stubbed fetch)
// and the environment are fakes: nothing reads a .env file or reaches anything.
// ---------------------------------------------------------------------------

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogger, LibraryEntryRecord, LibraryTriggerTarget, N8nWorkflowRecord } from "@jarvis/core";
import { N8N_ACCESS_TOOL_IDS } from "@jarvis/core";
import { ApprovalService, PermissionService } from "@jarvis/security";
import { buildIdempotencyKey, createN8nConfig, createN8nProvider, hashPayload } from "@jarvis/n8n";
import { createN8nAccessTools, ToolExecutor, ToolRegistry } from "@jarvis/tools";
import { MemoryOrgApprovals } from "./helpers/memory-org-approvals.js";
import { accessOver, memoryTenancy, type MemoryTenancy } from "./helpers/shared-access.js";
import { memoryN8nGrants, type MemoryN8nGrants } from "./helpers/memory-n8n-grants.js";
import { memoryN8nAccess, type MemoryN8nAccess } from "./helpers/memory-n8n-access.js";
import { n8nConnectionAccess, n8nRunGuard } from "../src/services/n8n-discovery-service.js";
import { N8nWorkflowAccessService } from "../src/services/n8n-access-service.js";
import { createN8nAccessRouter } from "../src/routes/n8n-access.js";
import { createSharedConnectionToolGate } from "../src/services/tenancy/shared-connection-access.js";
import { buildApprovalSummary } from "../src/services/approval-summary.js";
import { AutomationLibraryService } from "../src/services/automation-library/library-service.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const ORG = "org-n8n";
const OTHER_ORG = "org-b";
const INSTANCE = "inst1";
const ENV = { N8N_BASE_URL: "https://n8n.customer.example" };
const realFetch = globalThis.fetch.bind(globalThis);

let tenancy: MemoryTenancy;
let grants: MemoryN8nGrants;
let rows: N8nWorkflowRecord[];
let accessStore: MemoryN8nAccess;
let entries: LibraryEntryRecord[];
/** What n8n answers for the narrow version-and-webhook read, per workflow id. */
let live: Record<string, LibraryTriggerTarget>;
let auditRejected: Array<Record<string, unknown>>;

const entry = (externalId: string, name: string, over: Partial<LibraryEntryRecord> = {}): LibraryEntryRecord =>
  ({
    externalId, name, active: true, presence: "present", versionId: "v1", lastSeenAt: new Date(0).toISOString(),
    nodeTypes: ["n8n-nodes-base.webhook"], nodeCount: 1, tags: [], ...over,
  }) as LibraryEntryRecord;

const target = (versionId: string, path: string): LibraryTriggerTarget => ({ versionId, webhooks: [{ path, method: "POST", authentication: "none" }] });

beforeEach(() => {
  tenancy = memoryTenancy({
    owners: { "n8n/rest": ORG },
    members: [
      { userId: "owner-1", tenantId: ORG, role: "owner" },
      { userId: "admin-1", tenantId: ORG, role: "admin" },
      { userId: "member-1", tenantId: ORG, role: "member" },
      { userId: "member-2", tenantId: ORG, role: "member" },
      { userId: "viewer-1", tenantId: ORG, role: "viewer" },
      { userId: "outsider-1", tenantId: OTHER_ORG, role: "owner" },
    ],
  });
  grants = memoryN8nGrants(tenancy, ORG, ["owner-1", "admin-1", "member-1", "member-2", "viewer-1"]);
  rows = [];
  accessStore = memoryN8nAccess(tenancy, grants, () => rows);
  entries = [entry("wf7", "New Lead Follow-up"), entry("wf8", "Weekly Report")];
  live = { wf7: target("v1", "lead"), wf8: target("v1", "weekly") };
  auditRejected = [];
});
afterEach(() => vi.unstubAllGlobals());

const library = {
  async listEntries(scope: { tenantId: string; instanceKey: string }, query: { search?: string }) {
    const here = scope.tenantId === ORG && scope.instanceKey === INSTANCE;
    const items = here ? entries.filter((e) => !query.search || e.name.toLowerCase().includes(query.search.toLowerCase())) : [];
    return { items, total: items.length };
  },
  async findEntry(scope: { tenantId: string; instanceKey: string }, id: string) {
    return scope.tenantId === ORG && scope.instanceKey === INSTANCE ? (entries.find((e) => e.externalId === id) ?? null) : null;
  },
};
const triggerTargets = {
  fetchTriggerTarget: async (id: string) =>
    live[id] ? { ok: true as const, target: live[id]! } : { ok: false as const, error: { code: "PROVIDER_UNAVAILABLE" } },
};
const n8nAccess = () => n8nConnectionAccess(accessOver(tenancy), { grants, instanceKey: INSTANCE });
const service = (instanceKey: string | null = INSTANCE) =>
  new N8nWorkflowAccessService({
    access: accessOver(tenancy),
    workflowAccess: n8nConnectionAccess(accessOver(tenancy), { grants, instanceKey }),
    store: accessStore,
    library,
    instanceKey,
    triggerTargets,
    audit: { log: async (e) => void auditRejected.push(e) },
  });
const reader = (userId = "member-1") => grants.set(userId, "workflow_read");
const runner = (userId = "member-1") => (reader(userId), grants.set(userId, "workflow_execute"));
const value = <T>(result: { ok: true; value: T } | { ok: false; code: string }): T => {
  if (!result.ok) throw new Error(result.code);
  return result.value;
};
const requestWf7 = async (userId = "member-1") => {
  reader(userId);
  return value(await service().request(userId, "wf7")).request.requestId;
};
const assignedTo = (userId: string) => rows.filter((r) => r.userId === userId && r.isActive);

describe("owner self-service", () => {
  it("discovers the connection's workflows and adds one to their own list with no second person", async () => {
    const found = value(await service().available("owner-1"));
    expect(found.workflows.map((w) => [w.entryId, w.assigned])).toEqual([["wf7", false], ["wf8", false]]);
    expect(rows).toEqual([]); // connecting authorizes nothing

    expect(await service().addOwn("owner-1", "wf7")).toMatchObject({ ok: true, value: { outcome: "created", versionId: "v1" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: "owner-1", webhookPath: "lead", tenantId: ORG, instanceKey: INSTANCE, libraryEntryRef: "inst1:wf7", libraryVersionId: "v1" });
    expect(value(await service().mine("owner-1")).workflows.map((w) => w.name)).toEqual(["New Lead Follow-up"]);
    expect(accessStore.requests).toEqual([]);
  });

  it("gives no other account the workflow", async () => {
    await service().addOwn("owner-1", "wf7");
    for (const other of ["admin-1", "member-1", "member-2"]) expect(assignedTo(other)).toEqual([]);
    expect(await grants.listUserGrants({ tenantId: ORG, instanceKey: INSTANCE }, "member-1")).toEqual([]);
  });

  it("is the owner's alone", async () => {
    runner();
    for (const other of ["admin-1", "member-1", "viewer-1"]) {
      expect(await service().addOwn(other, "wf7"), other).toMatchObject({ ok: false, status: 403, code: "OWNER_ONLY" });
    }
    expect(rows).toEqual([]);
  });

  it("reaches nothing of another organization's connection", async () => {
    for (const result of [await service().available("outsider-1"), await service().addOwn("outsider-1", "wf7"), await service().mine("outsider-1")]) {
      expect(result).toMatchObject({ ok: false, code: "NOT_AVAILABLE" });
    }
    tenancy.setOwner("n8n", "rest", OTHER_ORG);
    expect(await service().addOwn("owner-1", "wf7")).toMatchObject({ ok: false, code: "NOT_AVAILABLE" });
    expect(rows).toEqual([]);
  });

  it("keeps the safety checks: version, one plain webhook, a current entry, a readable instance", async () => {
    const cases: Array<[() => void, string]> = [
      [() => (live.wf7 = target("v2", "lead")), "VERSION_CHANGED"],
      [() => (live.wf7 = { versionId: "v1", webhooks: [] }), "WEBHOOK_UNUSABLE"],
      [() => (live.wf7 = { versionId: "v1", webhooks: [{ path: "lead", method: "POST", authentication: "basicAuth" }] }), "WEBHOOK_UNUSABLE"],
      [() => delete live.wf7, "PROVIDER_UNAVAILABLE"],
      [() => (entries[0] = entry("wf7", "New Lead Follow-up", { presence: "missing" })), "ENTRY_STALE"],
    ];
    for (const [change, code] of cases) {
      entries = [entry("wf7", "New Lead Follow-up")];
      live = { wf7: target("v1", "lead") };
      change();
      expect(await service().addOwn("owner-1", "wf7"), code).toMatchObject({ ok: false, code });
    }
    expect(await service().addOwn("owner-1", "wf-unknown")).toMatchObject({ ok: false, code: "ENTRY_NOT_FOUND" });
    expect(await service(null).addOwn("owner-1", "wf7")).toMatchObject({ ok: false, code: "N8N_NOT_CONFIGURED" });
    expect(rows).toEqual([]);
  });

  it("does nothing when the confirmed name is not the workflow's", async () => {
    expect(await service().addOwn("owner-1", "wf7", { workflowName: "Weekly Report" })).toMatchObject({ ok: false, code: "NAME_MISMATCH" });
    expect(rows).toEqual([]);
  });
});

describe("member requests", () => {
  it("needs workflow_read to discover or request", async () => {
    for (const result of [await service().available("member-1"), await service().request("member-1", "wf7")]) {
      expect(result).toMatchObject({ ok: false, status: 403, code: "PERMISSION_DENIED" });
    }
    grants.set("member-1", "workflow_execute");
    expect(await service().available("member-1")).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(accessStore.requests).toEqual([]);
  });

  it("records a request that assigns, grants and approves nothing", async () => {
    reader();
    const asked = value(await service().request("member-1", "wf7"));
    expect(asked).toMatchObject({ existing: false, request: { workflowName: "New Lead Follow-up", versionId: "v1", status: "PENDING" } });
    expect(accessStore.requests[0]).toMatchObject({ tenantId: ORG, instanceKey: INSTANCE, requesterId: "member-1", entryId: "wf7" });
    expect(rows).toEqual([]);
    expect(await n8nAccess().canExecute("member-1")).toBe(false);
    expect(value(await service().mine("member-1"))).toMatchObject({ workflows: [], requests: [{ status: "PENDING" }] });
    expect(value(await service().available("member-1")).workflows[0]).toMatchObject({ requestStatus: "PENDING", assigned: false });
  });

  it("answers a duplicate with the waiting request", async () => {
    const first = await requestWf7();
    const again = value(await service().request("member-1", "wf7"));
    expect(again).toMatchObject({ existing: true, request: { requestId: first } });
    expect(accessStore.requests).toHaveLength(1);
  });

  it("refuses an unknown or other organization's workflow id, a viewer, an owner and an outsider", async () => {
    reader();
    reader("viewer-1");
    expect(await service().request("member-1", "wf-elsewhere")).toMatchObject({ ok: false, code: "ENTRY_NOT_FOUND" });
    expect(await service().request("viewer-1", "wf7")).toMatchObject({ ok: false, code: "ROLE_NOT_ELIGIBLE" });
    expect(await service().request("owner-1", "wf7")).toMatchObject({ ok: false, code: "OWNER_SELF_SERVICE" });
    expect(await service().request("outsider-1", "wf7")).toMatchObject({ ok: false, code: "NOT_AVAILABLE" });
    expect(accessStore.requests).toEqual([]);
  });
});

describe("review", () => {
  it("shows an owner and an admin safe details of their organization's pending requests", async () => {
    await requestWf7();
    for (const actor of ["owner-1", "admin-1"]) {
      const listed = value(await service().pending(actor));
      expect(listed.requests[0]).toMatchObject({
        workflowName: "New Lead Follow-up", versionId: "v1", connectionId: INSTANCE, inputContract: "unknown",
        description: null, versionCurrent: true, member: { userId: "member-1" },
      });
      expect(JSON.stringify(listed)).not.toMatch(/lead"|webhook|customer\.example|nodeTypes/i);
    }
  });

  it("assigns to the requester alone when an owner or an admin approves", async () => {
    for (const actor of ["owner-1", "admin-1"]) {
      rows = [];
      accessStore = memoryN8nAccess(tenancy, grants, () => rows);
      const id = await requestWf7();
      expect(await service().approve(actor, id)).toMatchObject({ ok: true, value: { outcome: "approved", memberCanExecute: false } });
      expect(rows.map((r) => r.userId)).toEqual(["member-1"]);
      expect(rows[0]).toMatchObject({ libraryVersionId: "v1", webhookPath: "lead" });
    }
    expect(await n8nAccess().canExecute("member-1")).toBe(false); // assigning granted nothing
  });

  it("refuses a member, a viewer, another organization and the requester's own request", async () => {
    const id = await requestWf7();
    for (const actor of ["member-1", "member-2", "viewer-1", "outsider-1"]) {
      expect((await service().approve(actor, id)).ok, actor).toBe(false);
      expect((await service().reject(actor, id)).ok, actor).toBe(false);
      expect((await service().pending(actor)).ok, actor).toBe(false);
    }
    const own = await requestWf7("admin-1");
    expect(await service().approve("admin-1", own)).toMatchObject({ ok: false, code: "SELF_REVIEW" });
    expect(await service().approve("owner-1", "req-unknown")).toMatchObject({ ok: false, code: "REQUEST_NOT_FOUND" });
    expect(rows).toEqual([]);
  });

  it("assigns nothing on rejection", async () => {
    const id = await requestWf7();
    expect(await service().reject("owner-1", id)).toMatchObject({ ok: true, value: { outcome: "rejected" } });
    expect(await service().reject("admin-1", id)).toMatchObject({ ok: true, value: { outcome: "already_rejected" } });
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: false, code: "ALREADY_DECIDED" });
    expect(rows).toEqual([]);
  });

  it("is idempotent, and a repeat never brings back a revoked assignment", async () => {
    const id = await requestWf7();
    await service().approve("owner-1", id);
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: true, value: { outcome: "already_approved" } });
    expect(await service().reject("owner-1", id)).toMatchObject({ ok: false, code: "ALREADY_DECIDED" });
    expect(rows).toHaveLength(1);
    await service().revoke("owner-1", rows[0]!.id);
    await service().approve("owner-1", id);
    expect(assignedTo("member-1")).toEqual([]);
  });

  it("never approves a workflow that changed since it was requested", async () => {
    const id = await requestWf7();
    live.wf7 = target("v2", "lead");
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: false, code: "VERSION_CHANGED" });
    entries[0] = entry("wf7", "New Lead Follow-up", { versionId: "v2" });
    expect(value(await service().pending("owner-1")).requests[0]!.versionCurrent).toBe(false);
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: false, code: "VERSION_CHANGED" });
    expect(rows).toEqual([]);
    expect(accessStore.requests[0]!.status).toBe("PENDING");
  });

  it("refuses when the requester may no longer see it, or the confirmed names do not match", async () => {
    const id = await requestWf7();
    expect(await service().approve("owner-1", id, { workflowName: "Weekly Report" })).toMatchObject({ ok: false, code: "NAME_MISMATCH" });
    expect(await service().approve("owner-1", id, { memberName: "member-2" })).toMatchObject({ ok: false, code: "NAME_MISMATCH" });
    grants.clear("member-1");
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: false, code: "REQUESTER_NOT_ELIGIBLE" });
    expect(rows).toEqual([]);
  });

  it("does not decide anything when the store cannot be reached", async () => {
    const id = await requestWf7();
    accessStore.failing = true;
    expect(await service().approve("owner-1", id)).toMatchObject({ ok: false, status: 503 });
    expect(await service().revoke("owner-1", "anything")).toMatchObject({ ok: false, status: 503 });
  });
});

describe("revocation", () => {
  async function twoAssigned() {
    for (const member of ["member-1", "member-2"]) await service().approve("owner-1", await requestWf7(member));
  }

  it("takes one member's assignment, and leaves the other's, the grants and the row", async () => {
    runner();
    await twoAssigned();
    const listed = value(await service().assignments("admin-1"));
    const mine = listed.assignments.find((a) => a.member.userId === "member-1")!;
    expect(await service().revoke("admin-1", mine.assignmentId)).toMatchObject({ ok: true, value: { outcome: "revoked" } });
    expect(assignedTo("member-1")).toEqual([]);
    expect(assignedTo("member-2")).toHaveLength(1);
    expect(rows).toHaveLength(2); // history keeps its workflow row
    expect(await n8nAccess().canExecute("member-1")).toBe(true);
    expect(accessStore.audit).toContain("admin-1 revoke member-1");
  });

  it("is for owners and admins of this organization only", async () => {
    await twoAssigned();
    for (const actor of ["member-1", "viewer-1", "outsider-1"]) {
      expect((await service().revoke(actor, rows[0]!.id)).ok, actor).toBe(false);
      expect((await service().assignments(actor)).ok, actor).toBe(false);
    }
    expect(await service("inst2").revoke("owner-1", rows[0]!.id)).toMatchObject({ ok: false, code: "ASSIGNMENT_NOT_FOUND" });
    expect(rows.every((r) => r.isActive)).toBe(true);
  });
});

describe("a run of an assigned workflow", () => {
  let posts: string[];
  let beforeDispatch: () => void;

  function setup() {
    posts = [];
    beforeDispatch = () => undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string) => (posts.push(String(url)), new Response("{}", { status: 200 }))));
    const executions: Array<{ id: string; status: string; key: string; transmitted: boolean }> = [];
    const workflows = {
      findWorkflowForUser: async (userId: string, id: string) => {
        const hit = rows.find((r) => r.id === id && r.userId === userId && r.isActive);
        return hit ? { ...hit } : null;
      },
    };
    const repo = {
      ...workflows,
      listRunKeys: async () => [],
      beginExecution: async ({ idempotencyKey }: { idempotencyKey: string }) => {
        beforeDispatch();
        const found = executions.find((e) => e.key === idempotencyKey && !(e.status === "FAILED" && !e.transmitted));
        if (found) return { record: found, created: false };
        const record = { id: `run-${executions.length + 1}`, status: "TRIGGERED", key: idempotencyKey, transmitted: false };
        executions.push(record);
        return { record, created: true };
      },
      markTransmitting: async (id: string) => ((executions.find((e) => e.id === id)!.transmitted = true), true),
      markTriggered: async () => true,
      markFailed: async (id: string) => ((executions.find((e) => e.id === id)!.status = "FAILED"), true),
    };
    const registry = new ToolRegistry();
    registry.register(
      preApprovedN8nTool(
        createN8nProvider({ config: createN8nConfig({ baseUrl: ENV.N8N_BASE_URL, apiKey: "k", callbackSecret: "s" }) }),
        repo as never,
        { hashPayload, buildIdempotencyKey },
        undefined,
        n8nAccess(),
        n8nRunGuard({ workflows, observer: { recordObservedVersion: async () => undefined }, access: n8nAccess(), versions: triggerTargets })
      )
    );
    for (const tool of createN8nAccessTools(service())) registry.register(tool);
    const approvals = new MemoryOrgApprovals(tenancy);
    const executor = new ToolExecutor(registry, new PermissionService(), new ApprovalService(approvals), { log: async () => undefined } as unknown as AuditLogger, {
      accessGate: createSharedConnectionToolGate(accessOver(tenancy), n8nAccess()),
    });
    const call = (userId: string, toolId: string, params: Record<string, unknown>, extra: { approvalId?: string; inputMode?: "voice" | "text" } = {}) =>
      executor.execute({ toolId, params, userId, role: "owner", traceId: "t", ...extra });
    const run = (userId: string, workflowId: string, approvalId?: string) =>
      call(userId, "n8n.trigger", { workflowId, payload: { a: 1 } }, approvalId ? { approvalId } : {});
    const confirm = async (userId: string, toolId: string, params: Record<string, unknown>) => {
      const asked = await call(userId, toolId, params);
      if (asked.status !== "approval_pending") throw new Error(`${asked.status} ${asked.error}`);
      expect(await approvals.decide(asked.approvalId!, userId, "approved")).toBe("ok");
      return asked.approvalId!;
    };
    return { call, run, confirm, approvals, executions };
  }

  async function assignedRun() {
    runner();
    await service().approve("owner-1", await requestWf7());
    return rows[0]!.id;
  }

  it("runs for the assigned, granted member only after their own approval; assigning approved nothing", async () => {
    const workflowId = await assignedRun();
    const { run, confirm, executions, approvals } = setup();
    expect(approvals.rows.size).toBe(0);
    expect((await run("member-1", workflowId)).status).toBe("approval_pending");
    expect(posts).toEqual([]);
    const approvalId = await confirm("member-1", "n8n.trigger", { workflowId, payload: { a: 1 } });
    expect((await run("member-1", workflowId, approvalId)).status).toBe("completed");
    await run("member-1", workflowId, approvalId); // the same run, nothing more sent
    expect(posts).toHaveLength(1);
    expect(executions).toHaveLength(1);
  });

  it("sends nothing for a member without the assignment", async () => {
    const workflowId = await assignedRun();
    runner("member-2");
    const { run, confirm } = setup();
    const approvalId = await confirm("member-2", "n8n.trigger", { workflowId, payload: { a: 1 } });
    expect((await run("member-2", workflowId, approvalId)).result?.success).toBe(false);
    expect(posts).toEqual([]);
  });

  it("sends nothing for an assigned member without workflow_execute", async () => {
    reader();
    await service().approve("owner-1", await requestWf7());
    const { run } = setup();
    expect((await run("member-1", rows[0]!.id)).status).toBe("permission_denied");
    expect(posts).toEqual([]);
  });

  it("blocks an approved run whose assignment was revoked", async () => {
    const workflowId = await assignedRun();
    const { run, confirm, executions } = setup();
    const approvalId = await confirm("member-1", "n8n.trigger", { workflowId, payload: { a: 1 } });
    await service().revoke("owner-1", workflowId);
    expect((await run("member-1", workflowId, approvalId)).result?.success).toBe(false);
    expect(posts).toEqual([]);
    expect(executions).toEqual([]);
  });

  it("blocks an assignment revoked after every earlier check, immediately before transmission", async () => {
    const workflowId = await assignedRun();
    const { run, confirm, executions } = setup();
    const approvalId = await confirm("member-1", "n8n.trigger", { workflowId, payload: { a: 1 } });
    beforeDispatch = () => (rows[0]!.isActive = false);
    const result = await run("member-1", workflowId, approvalId);
    expect(result.result?.success).toBe(false);
    expect(result.result?.error).toContain("Nothing was sent");
    expect(posts).toEqual([]);
    expect(executions[0]).toMatchObject({ status: "FAILED", transmitted: false });
  });

  it("keeps the run's history when the assignment is revoked afterwards", async () => {
    const workflowId = await assignedRun();
    const { run, confirm, executions } = setup();
    await run("member-1", workflowId, await confirm("member-1", "n8n.trigger", { workflowId, payload: { a: 1 } }));
    await service().revoke("owner-1", workflowId);
    expect(executions).toHaveLength(1);
    expect(rows.map((r) => r.id)).toEqual([workflowId]);
  });

  describe("through the tools", () => {
    const add = { entryId: "wf7", workflowName: "New Lead Follow-up" };

    it("asks the owner to confirm adding their own workflow, then adds it", async () => {
      const { call, confirm } = setup();
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.add, add)).status).toBe("approval_pending");
      expect(rows).toEqual([]);
      const approvalId = await confirm("owner-1", N8N_ACCESS_TOOL_IDS.add, { ...add });
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.add, add, { approvalId })).result?.success).toBe(true);
      expect(rows.map((r) => r.userId)).toEqual(["owner-1"]);
    });

    it("never carries out a spoken confirmation", async () => {
      const { call, confirm } = setup();
      const approvalId = await confirm("owner-1", N8N_ACCESS_TOOL_IDS.add, add);
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.add, add, { approvalId, inputMode: "voice" })).status).toBe("permission_denied");
      expect(rows).toEqual([]);
    });

    it("approves and revokes only after the reviewer confirms the named workflow and member", async () => {
      const requestId = await requestWf7();
      const { call, confirm } = setup();
      const review = { requestId, decision: "approve", workflowName: "New Lead Follow-up", memberName: "member-1" };
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.review, review)).status).toBe("approval_pending");
      expect(rows).toEqual([]);
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.review, review, { approvalId: await confirm("owner-1", N8N_ACCESS_TOOL_IDS.review, review) })).result?.success).toBe(true);
      expect(rows.map((r) => r.userId)).toEqual(["member-1"]);

      const revoke = { assignmentId: rows[0]!.id, workflowName: "New Lead Follow-up", memberName: "member-1" };
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.revoke, revoke)).status).toBe("approval_pending");
      expect(rows[0]!.isActive).toBe(true);
      await call("owner-1", N8N_ACCESS_TOOL_IDS.revoke, revoke, { approvalId: await confirm("owner-1", N8N_ACCESS_TOOL_IDS.revoke, revoke) });
      expect(rows[0]!.isActive).toBe(false);
    });

    it("requires the names, and refuses an identity or a connection in the parameters", async () => {
      reader();
      const { call, confirm, approvals } = setup();
      expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.add, { entryId: "wf7" })).result?.success).not.toBe(true);
      expect(approvals.rows.size).toBe(0);
      for (const params of [{ ...add, userId: "member-1" }, { ...add, tenantId: OTHER_ORG }, { ...add, baseUrl: "https://x" }]) {
        // The executor may refuse malformed parameters before there is anything to confirm.
        const asked = await call("owner-1", N8N_ACCESS_TOOL_IDS.add, params);
        if (asked.status !== "approval_pending") {
          expect(asked.status, JSON.stringify(params)).toBe("failed");
          continue;
        }
        const approvalId = await confirm("owner-1", N8N_ACCESS_TOOL_IDS.add, params);
        expect((await call("owner-1", N8N_ACCESS_TOOL_IDS.add, params, { approvalId })).result?.success, JSON.stringify(params)).toBe(false);
      }
      expect((await call("member-1", N8N_ACCESS_TOOL_IDS.request, { entryId: "wf7", userId: "member-2" })).result?.success).toBe(false);
      expect(rows).toEqual([]);
      expect(accessStore.requests).toEqual([]);
    });

    it("lets a member request and see their own requests, and holds them to the same rules", async () => {
      reader();
      const { call } = setup();
      expect((await call("member-1", N8N_ACCESS_TOOL_IDS.available, {})).result?.success).toBe(true);
      expect((await call("member-1", N8N_ACCESS_TOOL_IDS.request, { entryId: "wf7" })).result?.success).toBe(true);
      expect(JSON.stringify((await call("member-1", N8N_ACCESS_TOOL_IDS.mine, {})).result?.data)).toContain("PENDING");
      expect((await call("member-1", N8N_ACCESS_TOOL_IDS.requests, {})).result?.success).toBe(false);
      expect((await call("member-2", N8N_ACCESS_TOOL_IDS.available, {})).result?.success).toBe(false);
    });
  });
});

describe("the access API", () => {
  let server: Server;
  let base = "";
  beforeAll(() => {
    const app = express();
    app.use(express.json());
    const tokenService = { verifyAccessToken: (token: string) => ({ userId: token.replace(/^tok-/, ""), role: "owner", email: "t@test.local" }) };
    app.use("/access", (req, res, next) => createN8nAccessRouter({ tokenService } as never, service())(req, res, next));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/access`;
  });
  afterAll(() => server.close());

  const call = async (userId: string | null, method: string, path: string, body?: unknown) => {
    const response = await realFetch(`${base}${path}`, {
      method,
      headers: { ...(userId ? { authorization: `Bearer tok-${userId}` } : {}), "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: (await response.json()) as { data?: any; error?: { code: string } } };
  };

  it("carries a request from asking to assignment and revocation", async () => {
    reader();
    expect((await call("member-1", "GET", "/available")).body.data.workflows).toHaveLength(2);
    expect((await call("member-1", "POST", "/requests", { entryId: "wf7" })).status).toBe(200);
    const pending = await call("owner-1", "GET", "/requests");
    const requestId = pending.body.data.requests[0].requestId;
    expect((await call("owner-1", "POST", `/requests/${requestId}/approve`)).body.data.outcome).toBe("approved");
    expect((await call("member-1", "GET", "/mine")).body.data.workflows).toHaveLength(1);
    const assignmentId = (await call("owner-1", "GET", "/assignments")).body.data.assignments[0].assignmentId;
    expect((await call("owner-1", "DELETE", `/assignments/${assignmentId}`)).body.data.outcome).toBe("revoked");
    await call("member-1", "POST", "/requests", { entryId: "wf8" });
    const other = (await call("owner-1", "GET", "/requests")).body.data.requests[0].requestId;
    expect((await call("owner-1", "POST", `/requests/${other}/reject`)).body.data.outcome).toBe("rejected");
    expect((await call("owner-1", "POST", "/workflows/wf8")).body.data.outcome).toBe("created");
  });

  it("takes identity from the session and refuses a caller-named scope", async () => {
    expect((await call(null, "GET", "/mine")).status).toBe(401);
    expect((await call("member-1", "GET", "/requests")).status).toBe(403);
    expect((await call("owner-1", "POST", "/workflows/wf7", { tenantId: OTHER_ORG })).body.error?.code).toBe("REQUEST_SCOPE_REFUSED");
    expect((await call("member-1", "POST", "/requests", { entryId: "wf7", userId: "member-2" })).body.error?.code).toBe("REQUEST_SCOPE_REFUSED");
    expect((await call("member-1", "POST", "/requests", { entryId: "wf7", note: "x" })).body.error?.code).toBe("INVALID_REQUEST");
    expect(rows).toEqual([]);
    expect(accessStore.requests).toEqual([]);
  });
});

describe("browsing the Automation Library needs workflow_read too", () => {
  const browser = () =>
    new AutomationLibraryService({
      store: library,
      access: accessOver(tenancy),
      source: { pages: {}, instanceKey: INSTANCE },
      audit: { log: async () => undefined },
      workflowAccess: n8nAccess(),
    } as never);
  const query = { page: 1, limit: 50 };

  it("shows a member or viewer no workflow without it", async () => {
    for (const userId of ["member-1", "viewer-1"]) {
      expect(await browser().list(userId, query)).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
      expect(await browser().inspect(userId, "wf7")).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
      expect((await browser().resolveCatalog(userId, "read")).ok).toBe(false);
    }
  });

  it("shows them with it, and owners and admins by role", async () => {
    reader();
    for (const userId of ["member-1", "owner-1", "admin-1"]) expect((await browser().list(userId, query)).ok, userId).toBe(true);
    expect((await browser().inspect("member-1", "wf7")).ok).toBe(true);
  });
});

describe("the container wires one access service", () => {
  it("gives the routes and the tools the same instance", () => {
    const container = readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");
    expect(container).toContain("new N8nWorkflowAccessService(");
    expect(container).toContain("createN8nAccessTools(n8nWorkflowAccess)");
    expect(container).toContain("new PrismaN8nAccessRepository(prisma)");
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(index).toContain('app.use("/api/v1/n8n/access", createN8nAccessRouter(container, container.n8nWorkflowAccess))');
  });
});

describe("what the confirmation card says", () => {
  const names = { workflowName: "New Lead Follow-up", memberName: "Priya" };

  it("names the workflow and the member, and which way the decision goes", () => {
    const said = (toolId: string, params: Record<string, unknown>) => buildApprovalSummary(toolId, params).actionSummary;
    expect(said(N8N_ACCESS_TOOL_IDS.add, { entryId: "wf7", workflowName: names.workflowName })).toContain('"New Lead Follow-up" to your own automations');
    expect(said(N8N_ACCESS_TOOL_IDS.review, { requestId: "r", decision: "approve", ...names })).toBe('Give Priya the workflow "New Lead Follow-up". This approves no run.');
    expect(said(N8N_ACCESS_TOOL_IDS.review, { requestId: "r", decision: "reject", ...names })).toContain("Reject Priya's request");
    expect(said(N8N_ACCESS_TOOL_IDS.revoke, { assignmentId: "a", ...names })).toContain("Remove the workflow");
  });
});
