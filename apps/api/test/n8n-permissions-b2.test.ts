// ---------------------------------------------------------------------------
// n8n Phase B.2 — Organization grants, enforced on the real path.
//
// The real access reader and role table, grant service and router, discovery,
// run guard, trigger tool, transport, executor, gate and approval service. The
// database, the instance (a stubbed fetch) and the environment are fakes:
// nothing reads a .env file or reaches anything.
// ---------------------------------------------------------------------------

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogger, LibraryTriggerTarget, N8nWorkflowRecord } from "@jarvis/core";
import { ApprovalService, PermissionService } from "@jarvis/security";
import { buildIdempotencyKey, createN8nConfig, createN8nProvider, hashPayload } from "@jarvis/n8n";
import { ToolExecutor, ToolRegistry } from "@jarvis/tools";
import { MemoryOrgApprovals } from "./helpers/memory-org-approvals.js";
import { accessOver, memoryTenancy, type MemoryTenancy } from "./helpers/shared-access.js";
import { memoryN8nGrants, type MemoryN8nGrants } from "./helpers/memory-n8n-grants.js";
import {
  DeploymentN8nConnectionProvider,
  N8nDiscoveryService,
  authorizedWorkflowReader,
  n8nConnectionAccess,
  n8nRunGuard,
} from "../src/services/n8n-discovery-service.js";
import { N8nPermissionService } from "../src/services/n8n-permission-service.js";
import { createN8nPermissionRouter } from "../src/routes/n8n-permissions.js";
import { createSharedConnectionToolGate } from "../src/services/tenancy/shared-connection-access.js";
import { preApprovedN8nTool } from "./helpers/preapproved-n8n.js";

const ORG = "org-n8n";
const INSTANCE = "inst1";
const ENV = { N8N_BASE_URL: "https://n8n.customer.example", N8N_API_KEY: "N8N-API-KEY-VALUE-1234567890", N8N_CALLBACK_SECRET: "N8N-CALLBACK-VALUE-0987654321" };
const BOTH = ["workflow_read", "workflow_execute"] as const;
const realFetch = globalThis.fetch.bind(globalThis);

let tenancy: MemoryTenancy;
let grants: MemoryN8nGrants;
let rows: N8nWorkflowRecord[];

const row = (id: string, userId: string, over: Partial<N8nWorkflowRecord> = {}): N8nWorkflowRecord => ({
  id,
  userId,
  name: `Flow ${id}`,
  webhookPath: `hook-${id}`,
  isActive: true,
  createdAt: new Date(0),
  description: null,
  inputContract: null,
  tenantId: ORG,
  instanceKey: INSTANCE,
  libraryEntryRef: `${INSTANCE}:remote-${id}`,
  libraryVersionId: "v1",
  metadataVersionId: null,
  observedVersionId: null,
  ...over,
});

const store = {
  async listWorkflowsForUser(userId: string) {
    return rows.filter((r) => r.userId === userId && r.isActive);
  },
  async findWorkflowForUser(userId: string, workflowId: string) {
    const hit = rows.find((r) => r.id === workflowId && r.userId === userId && r.isActive);
    return hit ? { ...hit } : null;
  },
  async recordObservedVersion(userId: string, workflowId: string, versionId: string | null) {
    const hit = rows.find((r) => r.id === workflowId && r.userId === userId);
    if (hit) hit.observedVersionId = versionId;
  },
};

beforeEach(() => {
  tenancy = memoryTenancy({
    owners: { "n8n/rest": ORG },
    members: [
      { userId: "owner-1", tenantId: ORG, role: "owner" },
      { userId: "admin-1", tenantId: ORG, role: "admin" },
      { userId: "member-1", tenantId: ORG, role: "member" },
      { userId: "member-2", tenantId: ORG, role: "member" },
      { userId: "viewer-1", tenantId: ORG, role: "viewer" },
      { userId: "outsider-1", tenantId: "org-b", role: "owner" },
    ],
  });
  grants = memoryN8nGrants(tenancy, ORG, ["owner-1", "admin-1", "member-1", "member-2", "viewer-1", "outsider-1"]);
  rows = [row("wf-owner", "owner-1"), row("wf-member", "member-1"), row("wf-out", "outsider-1", { tenantId: "org-b" })];
});
afterEach(() => vi.unstubAllGlobals());

const options = () => ({ grants, instanceKey: INSTANCE });
const n8nAccess = () => n8nConnectionAccess(accessOver(tenancy), options());
const gate = () => createSharedConnectionToolGate(accessOver(tenancy), n8nAccess());
const permissions = () => new N8nPermissionService({ access: accessOver(tenancy), grants, instanceKey: INSTANCE, audit: { log: async () => undefined } });
const grantBoth = (userId = "member-1") => BOTH.forEach((p) => grants.set(userId, p));

describe("managing grants", () => {
  it("lets an owner and an admin grant and revoke, taking effect at once", async () => {
    for (const actor of ["owner-1", "admin-1"]) {
      expect(await permissions().grant(actor, "member-1", "workflow_read")).toMatchObject({ ok: true, value: { outcome: "granted" } });
      expect(await n8nAccess().canRead("member-1")).toBe(true);
      expect(await n8nAccess().canExecute("member-1")).toBe(false);
      expect(await permissions().grant(actor, "member-1", "workflow_execute")).toMatchObject({ ok: true });
      expect(await n8nAccess().canExecute("member-1")).toBe(true);
      expect(await permissions().revoke(actor, "member-1", "workflow_execute")).toMatchObject({ ok: true, value: { outcome: "revoked" } });
      expect(await n8nAccess().canExecute("member-1")).toBe(false);
      await permissions().revoke(actor, "member-1", "workflow_read");
      expect(await n8nAccess().canRead("member-1")).toBe(false);
    }
  });

  it("refuses a member, a viewer and an outsider, including for themselves", async () => {
    grantBoth("member-1");
    for (const [actor, target] of [["member-1", "member-1"], ["member-1", "member-2"], ["viewer-1", "viewer-1"], ["outsider-1", "member-2"]] as const) {
      const result = await permissions().grant(actor, target, "workflow_execute");
      expect(result.ok, `${actor} -> ${target}`).toBe(false);
      expect((await permissions().revoke(actor, target, "workflow_execute")).ok).toBe(false);
    }
    expect(await grants.listUserGrants({ tenantId: ORG, instanceKey: INSTANCE }, "member-2")).toEqual([]);
    expect((await permissions().view("member-1")).ok).toBe(false);
  });

  it("refuses somebody who is not a member of the owning organization", async () => {
    for (const target of ["outsider-1", "nobody-1"]) {
      expect(await permissions().grant("owner-1", target, "workflow_read")).toMatchObject({ ok: false, status: 404, code: "NOT_A_MEMBER" });
    }
  });

  it("refuses an unknown permission, an execute grant to a viewer and a grant to an admin", async () => {
    expect(await permissions().grant("owner-1", "member-1", "workflow_delete")).toMatchObject({ ok: false, status: 400 });
    expect(await permissions().grant("owner-1", "viewer-1", "workflow_execute")).toMatchObject({ ok: false, code: "ROLE_NOT_ELIGIBLE" });
    expect(await permissions().grant("owner-1", "admin-1", "workflow_read")).toMatchObject({ ok: false, code: "ROLE_NOT_ELIGIBLE" });
  });

  it("shows every member's effective permissions and the connection, and no secret", async () => {
    grants.set("member-1", "workflow_read");
    const view = await permissions().view("owner-1");
    if (!view.ok) throw new Error(view.code);
    expect(view.value.connection).toEqual({ provider: "n8n", connectionId: INSTANCE, kind: "customer_owned" });
    const by = Object.fromEntries(view.value.members.map((m) => [m.userId, m.effective]));
    expect(by).toMatchObject({
      "owner-1": { workflow_read: true, workflow_execute: true },
      "member-1": { workflow_read: true, workflow_execute: false },
      "member-2": { workflow_read: false, workflow_execute: false },
    });
    expect(by).not.toHaveProperty("outsider-1");
    expect(JSON.stringify(view)).not.toMatch(/n8n\.customer|API-KEY|CALLBACK/);
  });

  it("gives no grant of one instance to another", async () => {
    grantBoth();
    const elsewhere = n8nConnectionAccess(accessOver(tenancy), { grants, instanceKey: "inst2" });
    expect(await elsewhere.canRead("member-1")).toBe(false);
  });

  it("has nothing to manage without a connection, and refuses when authorization cannot be read", async () => {
    const unset = new N8nPermissionService({ access: accessOver(tenancy), grants, instanceKey: null, audit: { log: async () => undefined } });
    expect(await unset.grant("owner-1", "member-1", "workflow_read")).toMatchObject({ ok: false, status: 503 });
    grants.failing = true;
    expect(await permissions().grant("owner-1", "member-1", "workflow_read")).toMatchObject({ ok: false, status: 503 });
  });
});

describe("the grant API", () => {
  let server: Server;
  let base = "";
  beforeAll(() => {
    const app = express();
    app.use(express.json());
    const tokenService = { verifyAccessToken: (token: string) => ({ userId: token.replace(/^tok-/, ""), role: "owner", email: "t@test.local" }) };
    app.use("/permissions", (req, res, next) => createN8nPermissionRouter({ tokenService } as never, permissions())(req, res, next));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/permissions`;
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

  it("grants, lists and revokes for the session's own organization", async () => {
    expect((await call("owner-1", "PUT", "/members/member-1/workflow_read")).status).toBe(200);
    const listed = await call("owner-1", "GET", "");
    expect(listed.body.data.members.find((m: any) => m.userId === "member-1").effective.workflow_read).toBe(true);
    expect((await call("owner-1", "DELETE", "/members/member-1/workflow_read")).body.data.outcome).toBe("revoked");
  });

  it("takes identity from the session and refuses a caller-named scope", async () => {
    expect((await call(null, "GET", "")).status).toBe(401);
    expect((await call("member-1", "PUT", "/members/member-1/workflow_execute")).status).toBe(403);
    expect((await call("owner-1", "PUT", "/members/member-1/workflow_read", { tenantId: "org-b" })).body.error?.code).toBe("REQUEST_SCOPE_REFUSED");
    expect((await call("outsider-1", "GET", "")).body.error?.code).toBe("NOT_AVAILABLE");
  });
});

describe("discovery by grant and connection", () => {
  const discover = (userId: string, instanceKey = INSTANCE) =>
    new N8nDiscoveryService({
      connections: new DeploymentN8nConnectionProvider({ env: ENV, access: accessOver(tenancy), grants, instanceKey, probe: async () => true }),
      workflows: store,
    }).discover(userId, { limit: 50 });

  it("shows a member nothing without workflow_read", async () => {
    expect((await discover("member-1")).state).toBe("PERMISSION_DENIED");
    grants.set("member-1", "workflow_execute");
    expect((await discover("member-1")).state).toBe("PERMISSION_DENIED");
  });

  it("lists for a reader without execute, and says they may not run", async () => {
    grants.set("member-1", "workflow_read");
    expect(await discover("member-1")).toMatchObject({ state: "WORKFLOWS_AVAILABLE", canExecute: false, total: 1 });
  });

  it("lists only rows bound to this organization and instance, counting the rest", async () => {
    rows.push(
      row("wf-legacy", "owner-1", { tenantId: null, instanceKey: null }),
      row("wf-other-instance", "owner-1", { instanceKey: "inst2" }),
      row("wf-other-org", "owner-1", { tenantId: "org-b" })
    );
    const result = await discover("owner-1");
    expect(result).toMatchObject({ state: "WORKFLOWS_AVAILABLE", total: 1, needsReapproval: 3 });
    expect(JSON.stringify(result)).not.toMatch(/wf-legacy|wf-other/);
    expect(await discover("owner-1", "inst9")).toMatchObject({ state: "NO_WORKFLOWS", needsReapproval: 4 });

    const names = await authorizedWorkflowReader(store, accessOver(tenancy), options()).listWorkflowsForUser("owner-1");
    expect(names.map((w) => w.id)).toEqual(["wf-owner"]);
  });

  it("marks a changed workflow and an outdated contract, and does not present the old contract as current", async () => {
    const contract = { source: "declared", fields: [{ name: "email", type: "string", required: true }] };
    Object.assign(rows[0]!, { inputContract: contract, metadataVersionId: "v0", description: "old words" });
    let result = await discover("owner-1");
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error(result.state);
    expect(result.workflows[0]).toMatchObject({ inputs: { source: "unknown" }, runnable: false, description: null });
    expect(rows[0]!.inputContract).toEqual(contract); // kept for review

    Object.assign(rows[0]!, { metadataVersionId: "v1", observedVersionId: "v2" });
    result = await discover("owner-1");
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error(result.state);
    expect(result.workflows[0]).toMatchObject({ runnable: false, inputs: { source: "unknown" } });
    expect(result.workflows[0]!.review).toContain("changed in n8n");
  });
});

describe("execution on the real path", () => {
  let version: string | null;
  let versionRead: "ok" | "fail";
  let posts: string[];
  /** Runs between the run being claimed and the request being dispatched. */
  let beforeDispatch: () => void;

  function setup() {
    posts = [];
    version = "v1";
    versionRead = "ok";
    beforeDispatch = () => undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string) => {
      posts.push(String(url));
      return new Response("{}", { status: 200 });
    }));
    const executions: Array<{ id: string; status: string; key: string; transmitted: boolean }> = [];
    const repo = {
      findWorkflowForUser: store.findWorkflowForUser,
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
    const versions = {
      fetchTriggerTarget: async (): Promise<{ ok: true; target: LibraryTriggerTarget } | { ok: false; error: { code: string } }> =>
        versionRead === "ok" ? { ok: true, target: { versionId: version, webhooks: [] } } : { ok: false, error: { code: "PROVIDER_UNAVAILABLE" } },
    };
    const registry = new ToolRegistry();
    registry.register(
      preApprovedN8nTool(
        createN8nProvider({ config: createN8nConfig({ baseUrl: ENV.N8N_BASE_URL, apiKey: "k", callbackSecret: "s" }) }),
        repo as never,
        { hashPayload, buildIdempotencyKey },
        undefined,
        n8nAccess(),
        n8nRunGuard({ workflows: store, observer: store, access: n8nAccess(), versions })
      )
    );
    const approvals = new MemoryOrgApprovals(tenancy);
    const executor = new ToolExecutor(registry, new PermissionService(), new ApprovalService(approvals), { log: async () => undefined } as unknown as AuditLogger, {
      accessGate: gate(),
    });
    const run = (userId: string, workflowId: string, approvalId?: string, payload: Record<string, unknown> = { a: 1 }) =>
      executor.execute({ toolId: "n8n.trigger", params: { workflowId, payload }, userId, role: "owner", traceId: "t", ...(approvalId ? { approvalId } : {}) });
    const approved = async (userId = "member-1", workflowId = "wf-member") => {
      const asked = await run(userId, workflowId);
      if (asked.status !== "approval_pending") throw new Error(`${asked.status} ${asked.error}`);
      expect(await approvals.decide(asked.approvalId!, userId, "approved")).toBe("ok");
      return asked.approvalId!;
    };
    return { run, approved, approvals, executions };
  }

  it("runs for a granted member, only after their own approval", async () => {
    grantBoth();
    const { run, approved, executions } = setup();
    expect((await run("member-1", "wf-member")).status).toBe("approval_pending");
    expect(posts).toEqual([]);
    const id = await approved();
    expect((await run("member-1", "wf-member", id)).status).toBe("completed");
    expect(posts).toHaveLength(1);
    // The same approved payload again is the same run: nothing more is sent.
    await run("member-1", "wf-member", id);
    expect(posts).toHaveLength(1);
    expect(executions).toHaveLength(1);
  });

  it("asks nobody and sends nothing for a member without execute", async () => {
    grants.set("member-1", "workflow_read");
    const { run, approvals } = setup();
    expect((await run("member-1", "wf-member")).status).toBe("permission_denied");
    expect(approvals.rows.size).toBe(0);
    expect(posts).toEqual([]);
  });

  it("lets nobody approve another's run, and no approval serve another account", async () => {
    grantBoth("member-1");
    grantBoth("member-2");
    rows.push(row("wf-member2", "member-2"));
    const { run, approvals } = setup();
    const asked = await run("member-1", "wf-member");
    for (const other of ["owner-1", "admin-1", "member-2"]) {
      expect(await approvals.decide(asked.approvalId!, other, "approved")).not.toBe("ok");
    }
    await approvals.decide(asked.approvalId!, "member-1", "approved");
    expect((await run("member-2", "wf-member", asked.approvalId)).result?.success).not.toBe(true);
    // Granting a permission approved nothing.
    expect((await run("member-2", "wf-member2")).status).toBe("approval_pending");
    expect(posts).toEqual([]);
  });

  it("blocks an approved run whose grant was revoked", async () => {
    grantBoth();
    const { run, approved } = setup();
    const id = await approved();
    await permissions().revoke("owner-1", "member-1", "workflow_execute");
    expect((await run("member-1", "wf-member", id)).status).toBe("permission_denied");
    expect(posts).toEqual([]);
  });

  it("blocks a run revoked after every earlier check, immediately before transmission", async () => {
    grantBoth();
    const { run, approved, executions } = setup();
    const id = await approved();
    beforeDispatch = () => grants.clear("member-1");
    const result = await run("member-1", "wf-member", id);
    expect(result.result?.success).toBe(false);
    expect(result.result?.error).toContain("Nothing was sent");
    expect(posts).toEqual([]);
    expect(executions[0]).toMatchObject({ status: "FAILED", transmitted: false });
  });

  it("blocks a run whose membership or connection changed before transmission", async () => {
    for (const change of [
      () => tenancy.setOwner("n8n", "rest", "org-b"),
      () => (rows[1]!.instanceKey = "inst2"),
      () => (rows[1]!.isActive = false),
    ]) {
      rows = [row("wf-owner", "owner-1"), row("wf-member", "member-1")];
      tenancy.setOwner("n8n", "rest", ORG);
      grantBoth();
      const { run, approved } = setup();
      const id = await approved();
      beforeDispatch = change;
      expect((await run("member-1", "wf-member", id)).result?.success).toBe(false);
      expect(posts).toEqual([]);
    }
  });

  it("refuses an unbound, cross-instance or cross-organization row", async () => {
    for (const over of [{ tenantId: null, instanceKey: null }, { instanceKey: "inst2" }, { tenantId: "org-b" }]) {
      rows = [row("wf-owner", "owner-1", over)];
      const { run, approved, executions } = setup();
      const id = await approved("owner-1", "wf-owner");
      expect((await run("owner-1", "wf-owner", id)).result?.error).toContain("not linked to the current n8n connection");
      expect(executions).toEqual([]);
      expect(posts).toEqual([]);
    }
  });

  it("blocks a workflow changed in n8n, remembers that, and does not approve the new version", async () => {
    const { run, approved } = setup();
    const id = await approved("owner-1", "wf-owner");
    version = "v2";
    expect((await run("owner-1", "wf-owner", id)).result?.error).toContain("changed in n8n");
    expect(rows[0]).toMatchObject({ observedVersionId: "v2", libraryVersionId: "v1" });
    expect(posts).toEqual([]);
  });

  it("is conservative when n8n gives no version", async () => {
    for (const unavailable of [() => (version = null), () => (versionRead = "fail")]) {
      const { run, approved } = setup();
      const id = await approved("owner-1", "wf-owner");
      unavailable();
      expect((await run("owner-1", "wf-owner", id)).result?.error).toContain("could not be confirmed");
      expect(posts).toEqual([]);
      expect(rows[0]!.observedVersionId).toBeNull();
    }
  });

  it("does not send against a contract written for an earlier version", async () => {
    Object.assign(rows[0]!, { inputContract: { source: "declared", fields: [{ name: "a", type: "number", required: true }] }, metadataVersionId: "v0" });
    const { run, approved } = setup();
    const id = await approved("owner-1", "wf-owner");
    expect((await run("owner-1", "wf-owner", id)).result?.error).toContain("earlier version");
    expect(posts).toEqual([]);
  });
});

describe("the container wires the enforced path", () => {
  const source = () => readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");

  it("gives the gate, the trigger and discovery the grant store and the instance", () => {
    const code = source();
    expect(code).toContain("createSharedConnectionToolGate(sharedAccess, n8nAccess)");
    expect(code).toContain("n8nRunGuard(");
    expect(code).toMatch(/n8nConnectionAccess\(sharedAccess, n8nGrantOptions\)/);
    expect(code).toContain("authorizedWorkflowReader(new PrismaN8nRepository(prisma), sharedAccess, n8nGrantOptions)");
  });

  it("mounts the grant API", () => {
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(index).toContain('app.use("/api/v1/n8n/permissions", createN8nPermissionRouter(container, container.n8nPermissions))');
  });
});
