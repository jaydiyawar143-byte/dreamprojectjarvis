// ---------------------------------------------------------------------------
// n8n Phase B.1 — who may see and run, whether n8n answers NOW, and how
// metadata gets from the library's API to discovery and the trigger.
//
// The real access reader and role table, the real services and router, the real
// executor and approval service where approval matters. n8n, the database and
// the environment are fakes: nothing here reads a .env file or reaches anything.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogger, N8nInputContract, N8nWorkflowMetadataPatch, N8nWorkflowRecord } from "@jarvis/core";
import { ApprovalService, PermissionService } from "@jarvis/security";
import { ToolExecutor, ToolRegistry } from "@jarvis/tools";
import { MemoryOrgApprovals } from "./helpers/memory-org-approvals.js";
import {
  DeploymentN8nConnectionProvider,
  N8nDiscoveryService,
  authorizedWorkflowReader,
  n8nConnectionAccess,
  storedInputContracts,
} from "../src/services/n8n-discovery-service.js";
import { createSharedConnectionToolGate } from "../src/services/tenancy/shared-connection-access.js";
import { createAutomationLibraryRouter } from "../src/routes/automation-library.js";
import { AutomationLibraryService } from "../src/services/automation-library/library-service.js";
import { accessOver, memoryTenancy, type MemoryTenancy } from "./helpers/shared-access.js";
import { memoryLibraryStore } from "./helpers/memory-library.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const ORG = "org-n8n";
const VALID_ENV = { N8N_BASE_URL: "https://n8n.customer.example", N8N_API_KEY: "N8N-API-KEY-VALUE-1234567890", N8N_CALLBACK_SECRET: "N8N-CALLBACK-VALUE-0987654321" };
const contract: N8nInputContract = { source: "declared", fields: [{ name: "email", type: "string", required: true }] };
const realFetch = globalThis.fetch.bind(globalThis);
const SCOPE_OPTIONS = { instanceKey: "inst1" };
/** Phase B.2 — a member holds only what was granted. */
const grantsOf = (held: Record<string, Array<"workflow_read" | "workflow_execute">>) => ({
  listUserGrants: async (_scope: unknown, userId: string) => held[userId] ?? [],
});
const MEMBER_READS = grantsOf({ "member-1": ["workflow_read"] });

let tenancy: MemoryTenancy;
let rows: N8nWorkflowRecord[];

const row = (id: string, userId: string, name: string): N8nWorkflowRecord => ({
  id,
  userId,
  name,
  webhookPath: `hook-${id}`,
  isActive: true,
  createdAt: new Date(0),
  description: null,
  inputContract: null,
  // Phase B.2 — bound to the connection, at the approved version.
  tenantId: userId === "outsider-1" ? "org-b" : ORG,
  instanceKey: "inst1",
  libraryEntryRef: `inst1:${id}`,
  libraryVersionId: "v1",
  metadataVersionId: "v1",
});

/** The repository's tenant rules, in memory. */
const store = {
  reads: [] as string[],
  async listWorkflowsForUser(userId: string) {
    this.reads.push(userId);
    return rows.filter((r) => r.userId === userId && r.isActive);
  },
  async findWorkflowForUser(userId: string, workflowId: string) {
    return rows.find((r) => r.id === workflowId && r.userId === userId && r.isActive) ?? null;
  },
  async updateWorkflowMetadata(userId: string, workflowId: string, patch: N8nWorkflowMetadataPatch, stamp?: { metadataVersionId: string | null }) {
    const hit = rows.find((r) => r.id === workflowId && r.userId === userId);
    if (!hit) return false;
    Object.assign(hit, patch, stamp ?? {});
    return true;
  },
};

beforeEach(() => {
  tenancy = memoryTenancy({
    owners: { "n8n/rest": ORG },
    members: [
      { userId: "owner-1", tenantId: ORG, role: "owner" },
      { userId: "owner-2", tenantId: ORG, role: "admin" },
      { userId: "member-1", tenantId: ORG, role: "member" },
      { userId: "outsider-1", tenantId: "org-b", role: "owner" },
    ],
  });
  rows = [row("wf-owner", "owner-1", "Invoice reminder"), row("wf-member", "member-1", "Member flow"), row("wf-out", "outsider-1", "Outsider flow")];
  store.reads = [];
});

const discovery = (probe: () => Promise<boolean>) =>
  new N8nDiscoveryService({
    connections: new DeploymentN8nConnectionProvider({ env: VALID_ENV, access: accessOver(tenancy), probe, grants: MEMBER_READS, ...SCOPE_OPTIONS }),
    workflows: store,
  });

describe("discovery: permission on the connection", () => {
  it("lets a member granted workflow_read see their workflows and says they may not run them", async () => {
    const result = await discovery(async () => true).discover("member-1", { limit: 50 });
    expect(result).toMatchObject({ state: "WORKFLOWS_AVAILABLE", canExecute: false, workflows: [{ workflowId: "wf-member" }] });
  });

  it("lets an owner see and run — only their own rows", async () => {
    const result = await discovery(async () => true).discover("owner-1", { limit: 50 });
    expect(result).toMatchObject({ state: "WORKFLOWS_AVAILABLE", canExecute: true, total: 1 });
    expect(JSON.stringify(result)).not.toContain("Member flow");
  });

  it("denies another organization's account, and everyone while nobody owns the connection — reading nothing, probing nothing", async () => {
    const probe = vi.fn(async () => true);
    expect((await discovery(probe).discover("outsider-1", { limit: 50 })).state).toBe("PERMISSION_DENIED");
    tenancy.setOwner("n8n", "rest", null);
    const result = await discovery(probe).discover("owner-1", { limit: 50 });
    expect(result.state).toBe("PERMISSION_DENIED");
    expect(result).not.toHaveProperty("workflows");
    expect(store.reads).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("is DISCOVERY_FAILED when the permission cannot be read, and denied when there is nothing to ask", async () => {
    const failing = new N8nDiscoveryService({
      connections: new DeploymentN8nConnectionProvider({ env: VALID_ENV, access: { check: async () => ({ allowed: false, code: "AUTHORIZATION_UNAVAILABLE", member: false }) } }),
      workflows: store,
    });
    expect((await failing.discover("owner-1", { limit: 50 })).state).toBe("DISCOVERY_FAILED");
    const unwired = new N8nDiscoveryService({ connections: new DeploymentN8nConnectionProvider({ env: VALID_ENV }), workflows: store });
    expect((await unwired.discover("owner-1", { limit: 50 })).state).toBe("PERMISSION_DENIED");
    expect(store.reads).toEqual([]);
  });
});

describe("discovery: health is asked now, once", () => {
  it("probes on every discovery and never relies on an earlier answer", async () => {
    let up = true;
    const probe = vi.fn(async () => up);
    const service = discovery(probe);
    expect((await service.discover("owner-1", { limit: 50 })).state).toBe("WORKFLOWS_AVAILABLE");
    up = false;
    expect((await service.discover("owner-1", { limit: 50 })).state).toBe("UNAVAILABLE");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("is one probe for a request with many workflows", async () => {
    rows = Array.from({ length: 20 }, (_, i) => row(`wf-${i}`, "owner-1", `Flow ${i}`));
    const probe = vi.fn(async () => true);
    await discovery(probe).discover("owner-1", { limit: 50 });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("treats a probe that throws as unreachable, saying nothing of what it threw", async () => {
    const result = await discovery(async () => Promise.reject(new Error("ECONNREFUSED https://SECRET.test"))).discover("owner-1", { limit: 50 });
    expect(result.state).toBe("UNAVAILABLE");
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("the container probes with the provider's own connection check, not a remembered verdict", () => {
    const source = readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");
    const start = source.indexOf("new N8nListWorkflowsTool(");
    const block = source.slice(start, source.indexOf("if (isN8nConfigured()) {", start));
    expect(block).toContain("createN8nProvider({ config: createN8nConfigFromEnv() }).checkConnection()");
    expect(block).not.toMatch(/buildView|health/);
    expect(block).toContain("access: sharedAccess");
  });

  it("the container hands the trigger the stored contracts and the execute permission", () => {
    const source = readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");
    expect(source).toContain("storedInputContracts(n8nRepo)");
    expect(source).toContain("n8nConnectionAccess(sharedAccess, n8nGrantOptions)");
    expect(source).not.toContain("noDeclaredContracts");
  });
});

describe("the stored contract and description", () => {
  it("reach discovery from the row, validated again on the way out", async () => {
    Object.assign(rows[0]!, { description: "Chases unpaid invoices", inputContract: contract });
    rows.push({ ...row("wf-bad", "owner-1", "Zed"), description: "password: SECRET123", inputContract: { source: "declared", nodes: ["SECRET"] } });
    const result = await discovery(async () => true).discover("owner-1", { limit: 50 });
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error(result.state);
    expect(result.workflows[0]).toMatchObject({ description: "Chases unpaid invoices", inputs: contract });
    expect(result.workflows[1]).toMatchObject({ description: null, inputs: { source: "unknown" } });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("is UNKNOWN for a row with none, and an error — never 'unknown' — for a corrupt one at the trigger", async () => {
    const source = storedInputContracts(store);
    expect(await source.contractFor("owner-1", "wf-owner")).toEqual({ source: "unknown" });
    rows[0]!.inputContract = contract;
    expect(await source.contractFor("owner-1", "wf-owner")).toEqual(contract);
    expect(await source.contractFor("member-1", "wf-owner")).toEqual({ source: "unknown" }); // another user's row is not read
    rows[0]!.inputContract = { source: "declared" };
    await expect(source.contractFor("owner-1", "wf-owner")).rejects.toThrow();
  });
});

describe("execution permission: the early gate and the narrow ports", () => {
  it("refuses n8n.trigger before any approval to a member and an outsider, and allows an owner", async () => {
    const gate = createSharedConnectionToolGate(accessOver(tenancy));
    expect(await gate.check({ toolId: "n8n.trigger", userId: "owner-1" })).toEqual({ allowed: true });
    expect(await gate.check({ toolId: "n8n.trigger", userId: "member-1" })).toMatchObject({ allowed: false });
    expect(await gate.check({ toolId: "n8n.trigger", userId: "outsider-1" })).toEqual({ allowed: false, reason: "n8n Automations is not available to your account." });
  });

  it("n8nConnectionAccess answers from the role, then the member's grant", async () => {
    expect(await n8nConnectionAccess(accessOver(tenancy), SCOPE_OPTIONS).canRead("member-1")).toBe(false);
    const access = n8nConnectionAccess(accessOver(tenancy), { ...SCOPE_OPTIONS, grants: MEMBER_READS });
    expect(await access.canExecute("owner-2")).toBe(true);
    expect(await access.canExecute("member-1")).toBe(false);
    expect(await access.canRead("member-1")).toBe(true);
    expect(await access.canRead("outsider-1")).toBe(false);
  });

  it("an agent's workflow directory reads no name before authorization", async () => {
    const directory = authorizedWorkflowReader(store, accessOver(tenancy), { ...SCOPE_OPTIONS, grants: MEMBER_READS });
    expect((await directory.listWorkflowsForUser("member-1")).map((w) => w.name)).toEqual(["Member flow"]);
    store.reads = [];
    await expect(directory.listWorkflowsForUser("outsider-1")).rejects.toThrow();
    expect(store.reads).toEqual([]);
  });
});

describe("approval stays bound to the exact workflow and payload", () => {
  const approved = { workflowId: "wf-owner", payload: { email: "a@b.test" } };
  const setup = () => {
    rows[0]!.inputContract = contract;
    const send = vi.fn(async () => ({ remoteExecutionId: null, responseSummary: null }));
    const repo = {
      findWorkflowForUser: store.findWorkflowForUser.bind(store),
      listRunKeys: async () => [],
      beginExecution: async () => ({ record: { id: "run-1", status: "TRIGGERED" }, created: true }),
      markTransmitting: async () => true,
      markTriggered: async () => {},
      markFailed: async () => {},
    };
    const registry = new ToolRegistry();
    registry.register(
      preApprovedN8nTool(
        { triggerWorkflow: send },
        repo as never,
        { hashPayload: () => "h", buildIdempotencyKey: () => "k" },
        storedInputContracts(store),
        n8nConnectionAccess(accessOver(tenancy), SCOPE_OPTIONS)
      )
    );
    const approvals = new MemoryOrgApprovals(tenancy);
    const executor = new ToolExecutor(registry, new PermissionService(), new ApprovalService(approvals), { log: async () => undefined } as unknown as AuditLogger, {
      accessGate: createSharedConnectionToolGate(accessOver(tenancy)),
    });
    const run = (userId: string, params: Record<string, unknown>, approvalId?: string) =>
      executor.execute({ toolId: "n8n.trigger", params, userId, role: "owner", traceId: "t", ...(approvalId ? { approvalId } : {}) });
    return { send, approvals, run };
  };

  it("runs the approved payload", async () => {
    const { send, approvals, run } = setup();
    const asked = await run("owner-1", approved);
    expect(asked.status).toBe("approval_pending");
    expect(await approvals.decide(asked.approvalId!, "owner-1", "approved")).toBe("ok");
    expect((await run("owner-1", approved, asked.approvalId)).status).toBe("completed");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not send a different payload on the approval of another", async () => {
    const { send, approvals, run } = setup();
    const asked = await run("owner-1", approved);
    await approvals.decide(asked.approvalId!, "owner-1", "approved");
    const swapped = await run("owner-1", { workflowId: "wf-owner", payload: { email: "other@b.test" } }, asked.approvalId);
    expect(swapped.status).toBe("approval_pending");
    expect(send).not.toHaveBeenCalled();
  });

  it("creates no approval at all for a member", async () => {
    const { send, approvals, run } = setup();
    expect((await run("member-1", { workflowId: "wf-member", payload: {} })).status).toBe("permission_denied");
    expect(approvals.rows.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("metadata through the Automation Library's API", () => {
  const audits: Array<{ action: string; result: string; metadata?: Record<string, unknown> }> = [];
  let server: Server;
  let base = "";
  let service: AutomationLibraryService;

  beforeAll(() => {
    const app = express();
    app.use(express.json());
    const tokenService = { verifyAccessToken: (token: string) => ({ userId: token.replace(/^tok-/, ""), role: "owner", email: "t@test.local" }) };
    app.use("/library", (req, res, next) => createAutomationLibraryRouter({ tokenService, automationLibrary: service } as never)(req, res, next));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/library/allowlist`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    audits.length = 0;
    service = new AutomationLibraryService({
      store: memoryLibraryStore(),
      access: accessOver(tenancy),
      source: { pages: { fetchPage: async () => ({ ok: true, workflows: [], nextCursor: null }) }, instanceKey: "inst1" },
      budget: undefined,
      workflowAccess: n8nConnectionAccess(accessOver(tenancy), { ...SCOPE_OPTIONS, grants: MEMBER_READS }),
      audit: { log: async (entry) => void audits.push(entry) },
      metadata: store,
    });
  });

  const call = async (userId: string | null, method: string, workflowId: string, body?: unknown) => {
    const response = await realFetch(`${base}/${workflowId}/metadata`, {
      method,
      headers: { ...(userId ? { authorization: `Bearer tok-${userId}` } : {}), "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as { data?: any; error?: { code: string; message: string } } };
  };

  it("declares, reads back, and clears — and the change is what the trigger then enforces", async () => {
    const put = await call("owner-1", "PUT", "wf-owner", { description: "Chases invoices", inputContract: contract });
    expect(put.status).toBe(200);
    expect((await call("owner-1", "GET", "wf-owner")).body.data).toMatchObject({ workflowId: "wf-owner", description: "Chases invoices", inputs: contract });
    expect(await storedInputContracts(store).contractFor("owner-1", "wf-owner")).toEqual(contract);

    await call("owner-1", "PUT", "wf-owner", { inputContract: null });
    expect((await call("owner-1", "GET", "wf-owner")).body.data).toMatchObject({ workflowId: "wf-owner", description: "Chases invoices", inputs: { source: "unknown" } });
    expect(put.text).not.toContain("hook-wf-owner");
  });

  it("refuses details for an unbound or changed workflow, and another organization's reads as absent", async () => {
    Object.assign(rows[0]!, { tenantId: null, instanceKey: null });
    expect((await call("owner-1", "PUT", "wf-owner", { description: "x" })).body.error?.code).toBe("WORKFLOW_NEEDS_REAPPROVAL");
    Object.assign(rows[0]!, { tenantId: ORG, instanceKey: "inst1", observedVersionId: "v2" });
    expect((await call("owner-1", "PUT", "wf-owner", { inputContract: contract })).body.error?.code).toBe("VERSION_CHANGED");
    expect((await call("owner-1", "GET", "wf-owner")).body.data.review.workflowChanged).toBe(true);
    Object.assign(rows[0]!, { tenantId: "org-b", observedVersionId: null });
    expect((await call("owner-1", "GET", "wf-owner")).body.error?.code).toBe("WORKFLOW_NOT_FOUND");
    expect(rows[0]).toMatchObject({ description: null, inputContract: null });
  });

  it("confirms outdated inputs only when inputs are declared, never by a description edit", async () => {
    Object.assign(rows[0]!, { inputContract: contract, metadataVersionId: "v0" });
    expect((await call("owner-1", "PUT", "wf-owner", { description: "new words" })).body.data.review.metadataOutdated).toBe(true);
    expect(rows[0]!.metadataVersionId).toBe("v0");
    expect((await call("owner-1", "PUT", "wf-owner", { inputContract: contract })).body.data.review.metadataOutdated).toBe(false);
    expect(rows[0]!.metadataVersionId).toBe("v1");
  });

  it("shows details to a member only with workflow_read", async () => {
    tenancy.setRole("member-2", ORG, "member");
    rows.push(row("wf-member2", "member-2", "Second"));
    expect((await call("member-2", "GET", "wf-member2")).body.error?.code).toBe("PERMISSION_DENIED");
    expect((await call("member-1", "GET", "wf-member")).status).toBe(200);
  });

  it("changes nothing else about the row: metadata makes nothing runnable", async () => {
    rows[0]!.isActive = false;
    expect((await call("owner-1", "PUT", "wf-owner", { description: "x" })).status).toBe(404);
    expect(rows[0]).toMatchObject({ isActive: false, description: null });
  });

  it("is for the row's owner who is an owner or admin of the n8n organization", async () => {
    expect((await call(null, "PUT", "wf-owner", { description: "x" })).status).toBe(401);
    // Another admin of the same organization still cannot touch somebody else's row.
    expect((await call("owner-2", "PUT", "wf-owner", { description: "x" })).body.error?.code).toBe("WORKFLOW_NOT_FOUND");
    expect((await call("member-1", "PUT", "wf-member", { description: "x" })).body.error?.code).toBe("PERMISSION_DENIED");
    expect((await call("outsider-1", "PUT", "wf-out", { description: "x" })).body.error?.code).toBe("NOT_AVAILABLE");
    expect((await call("outsider-1", "GET", "wf-out")).body.error?.code).toBe("NOT_AVAILABLE");
    expect(rows.every((r) => r.description === null)).toBe(true);
    // A member may read their own.
    expect((await call("member-1", "GET", "wf-member")).status).toBe(200);
  });

  it("refuses invalid, oversized and unknown input without repeating or logging it", async () => {
    for (const body of [
      {},
      { webhookPath: "SECRET" },
      { description: "password: SECRET123" },
      { description: "S".repeat(600) },
      { inputContract: { source: "declared", fields: [{ name: "a", type: "SECRET", required: true }] } },
    ]) {
      const response = await call("owner-1", "PUT", "wf-owner", body);
      expect(response.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(response.text).not.toContain("SECRET");
    }
    expect(JSON.stringify(audits)).not.toContain("SECRET");
    expect(rows[0]).toMatchObject({ description: null, inputContract: null });
  });

  it("audits ids and what kind of change it was, never the words", async () => {
    await call("owner-1", "PUT", "wf-owner", { description: "SECRET-WORDS about invoices", inputContract: contract });
    expect(audits).toContainEqual(expect.objectContaining({ action: "automation_library.workflow_metadata", result: "success" }));
    expect(JSON.stringify(audits)).not.toMatch(/SECRET-WORDS|email/);
  });
});
