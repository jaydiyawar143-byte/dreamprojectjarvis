// ---------------------------------------------------------------------------
// UEE Phase 1D — GET /api/v1/capabilities/diagnostics, the route.
//
// The router is the real one, driven the way Express would run it (its own
// middleware chain, the real authentication middleware). Behind it: the real
// CapabilityDiagnosticsService over the real SharedConnectionAccess and an
// in-memory tenancy. The route holds no logic, so these tests are about what
// reaches the service (nothing but the session's user id), what comes back
// (a fixed, explicit projection) and what the route is (one read-only GET that
// the `/:integration` route cannot swallow).
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import {
  SHARED_INTEGRATION_CONNECTORS,
  type AgentPolicy,
  type AuditEntry,
  type ITool,
  type TenantRole,
} from "@jarvis/core";
import { createCapabilitiesRouter } from "../src/routes/capabilities.js";
import { CapabilityService } from "../src/services/capabilities/capability-service.js";
import { CapabilityRegistry } from "../src/services/capabilities/capability-registry.js";
import {
  CapabilityDiagnosticsService,
  DIAGNOSTICS_NOT_AVAILABLE,
} from "../src/services/capabilities/diagnostics-service.js";
import { SharedConnectionAccess } from "../src/services/tenancy/shared-connection-access.js";
import { memoryTenancy } from "./helpers/shared-access.js";

const OP_ORG = "org-operator";
const TOKENS: Record<string, { userId: string; role: string; email: string }> = {
  "t-owner": { userId: "u-owner", role: "member", email: "owner@test.local" },
  "t-member": { userId: "u-member", role: "member", email: "member@test.local" },
  // An ACCOUNT-wide owner with no membership in the operator Organization.
  "t-platform-owner": { userId: "u-platform", role: "owner", email: "platform@test.local" },
};
const tokenService = { verifyAccessToken: (t: string) => TOKENS[t] ?? null };

const tool = (id: string): ITool =>
  ({ id, name: id, description: id, category: "system", risk: "READ_ONLY", parameters: [], requiresApproval: false,
     requiredPermissions: ["read"], version: "1", enabled: true, execute: async () => ({ success: true }), validate: () => true }) as ITool;

function build(options: { wired?: boolean } = {}) {
  const tenancy = memoryTenancy({
    owners: { "deployment/capabilities": OP_ORG },
    members: [
      { userId: "u-owner", tenantId: OP_ORG, role: "owner" as TenantRole },
      { userId: "u-member", tenantId: OP_ORG, role: "member" as TenantRole },
    ],
  });
  const real = new SharedConnectionAccess(tenancy);
  const check = vi.fn((...a: Parameters<SharedConnectionAccess["check"]>) => real.check(...a));
  const audits: Array<Omit<AuditEntry, "id" | "timestamp">> = [];
  const tools = { getAll: () => [tool("system.status"), tool("time.now")] };
  const policies = [{ agentId: "ops-agent", domain: "ops", allowedTools: ["system.status", "time.now"], writesRequireApproval: true } as unknown as AgentPolicy];
  const diagnostics = new CapabilityDiagnosticsService({
    access: { check } as never,
    capabilities: new CapabilityService({
      toolRegistry: tools,
      integrations: { listIntegrations: async () => [] },
      allowedToolIds: () => new Set(["system.status", "time.now"]),
    }),
    catalogue: new CapabilityRegistry({ tools, agentPolicies: () => policies }),
    tools,
    registeredAgentIds: () => ["ops-agent"],
    declaredPolicies: () => policies,
    audit: { log: async (e) => void audits.push(e) },
  });
  const container = {
    tokenService,
    capabilities: {},
    capabilityDiagnostics: options.wired === false ? null : diagnostics,
  } as unknown as Parameters<typeof createCapabilitiesRouter>[0];
  return { router: createCapabilitiesRouter(container), check, audits };
}

interface Reply { status: number; body: any }

async function call(
  router: unknown,
  options: { token?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown; traceId?: string; path?: string } = {}
): Promise<Reply> {
  const path = options.path ?? "/diagnostics";
  const stack = (router as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }).stack;
  const layer = stack.find((l) => l.route?.path === path && l.route.methods.get);
  if (!layer?.route) throw new Error(`no GET ${path}`);

  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const req = {
    method: "GET", path, query: options.query ?? {}, params: {}, body: options.body ?? {},
    headers, traceId: options.traceId,
    get: (h: string) => headers[h.toLowerCase()],
  };
  const res = { statusCode: 200, body: null as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; }, setHeader() {} };

  for (const entry of layer.route.stack) {
    let advanced = false;
    await entry.handle(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return { status: res.statusCode, body: res.body };
}

const TOP_LEVEL = ["agents", "generatedAt", "notExposed", "perspective", "rejected", "summary", "tools", "unregistered"];

describe("route shape", () => {
  it("is one authenticated GET, registered before the `/:integration` route that would swallow it", () => {
    const { router } = build();
    const stack = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack;
    const routes = stack.map((l) => l.route).filter(Boolean) as Array<{ path: string; methods: Record<string, boolean> }>;
    const diag = routes.filter((r) => r.path === "/diagnostics");
    expect(diag).toHaveLength(1);
    expect(Object.keys(diag[0]!.methods).filter((m) => diag[0]!.methods[m])).toEqual(["get"]);
    expect(routes.findIndex((r) => r.path === "/diagnostics")).toBeLessThan(routes.findIndex((r) => r.path === "/:integration"));
  });
});

describe("authentication and authorization", () => {
  it("answers 401 without a token, and runs nothing", async () => {
    const { router, check, audits } = build();
    const r = await call(router);
    expect(r.status).toBe(401);
    expect(check).not.toHaveBeenCalled();
    expect(audits).toEqual([]);
  });

  it("answers 200 to an owner of the operator Organization", async () => {
    const { router } = build();
    const r = await call(router, { token: "t-owner" });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

  it("answers a member, and an account-wide owner with no membership, with the same fixed 403", async () => {
    const { router } = build();
    const member = await call(router, { token: "t-member" });
    const platform = await call(router, { token: "t-platform-owner" });
    for (const r of [member, platform]) {
      expect(r.status).toBe(403);
      expect(r.body.error).toEqual({ code: "NOT_AVAILABLE", message: DIAGNOSTICS_NOT_AVAILABLE });
    }
    expect(JSON.stringify(member.body.error)).toBe(JSON.stringify(platform.body.error));
    expect(JSON.stringify(member.body)).not.toContain(OP_ORG);
  });

  it("answers 503 NOT_CONFIGURED where diagnostics are not wired", async () => {
    const { router } = build({ wired: false });
    const r = await call(router, { token: "t-owner" });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("NOT_CONFIGURED");
  });
});

describe("no tenant selection through the request", () => {
  it("ignores a tenant named in the query, a header or the body: the check sees only (user, deployment connector, diagnostics)", async () => {
    const { router, check } = build();
    const plain = await call(router, { token: "t-owner" });
    const crafted = await call(router, {
      token: "t-owner",
      query: { tenantId: "org-attacker", organizationId: "org-attacker", tenant: "org-attacker" },
      headers: { "x-tenant-id": "org-attacker", "x-organization-id": "org-attacker" },
      body: { tenantId: "org-attacker", connector: { providerId: "meta", connector: "ads" } },
    });
    expect(crafted.status).toBe(200);
    expect(crafted.body.data.summary).toEqual(plain.body.data.summary);
    for (const c of check.mock.calls) {
      expect(c).toEqual(["u-owner", SHARED_INTEGRATION_CONNECTORS.deployment, "diagnostics"]);
    }
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not let a crafted request turn a refusal into an answer", async () => {
    const { router } = build();
    const r = await call(router, {
      token: "t-member",
      query: { tenantId: OP_ORG }, headers: { "x-tenant-id": OP_ORG }, body: { tenantId: OP_ORG, role: "owner" },
    });
    expect(r.status).toBe(403);
  });
});

describe("the response and the audit row", () => {
  it("returns only the explicit projection, and nothing identifying the caller or an Organization", async () => {
    const { router } = build();
    const r = await call(router, { token: "t-owner" });
    expect(Object.keys(r.body.data).sort()).toEqual(TOP_LEVEL);
    expect(Object.keys(r.body.data.summary).sort()).toEqual([
      "executable", "planned", "registeredCapabilities", "registeredTools", "rejected", "requiresConfirmation",
      "totalCapabilities", "unavailable", "unknownMetadata", "usable",
    ]);
    const text = JSON.stringify(r.body);
    for (const secret of ["u-owner", "owner@test.local", OP_ORG, "Bearer", "t-owner"]) expect(text).not.toContain(secret);
  });

  it("writes one audit row carrying the request's trace id and counts only", async () => {
    const { router, audits } = build();
    const r = await call(router, { token: "t-owner", traceId: "trace-abc" });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: "u-owner", action: "capabilities.diagnostics", result: "success", traceId: "trace-abc" });
    expect(audits[0]!.metadata).toEqual(r.body.data.summary);
    expect(JSON.stringify(audits[0])).not.toContain("system.status");
  });

  it("writes no row for a refused request", async () => {
    const { router, audits } = build();
    await call(router, { token: "t-member" });
    await call(router, { token: "t-platform-owner" });
    expect(audits).toEqual([]);
  });
});
