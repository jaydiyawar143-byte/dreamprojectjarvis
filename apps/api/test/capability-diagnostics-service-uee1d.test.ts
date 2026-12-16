// ---------------------------------------------------------------------------
// UEE Phase 1D — capability diagnostics, the service.
//
// Real SharedConnectionAccess over an in-memory tenancy, the real policy table,
// the real CapabilityService and the real UEE-2 CapabilityRegistry. The doubles
// are the tool list, the integration state, the audit sink and the workflow
// source (a spy, to prove it is never asked).
//
// Weighted toward what the feature must NOT do: answer anyone who is not an
// owner or admin of the Organization that owns the `deployment` connection,
// read another user's state, carry a workflow, or invent what the code does not
// say.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import {
  SHARED_CONNECTOR_KEYS,
  SHARED_INTEGRATION_CONNECTORS,
  type AgentPolicy,
  type AuditEntry,
  type ConnectorOwnerLookup,
  type IntegrationView,
  type ITool,
  type RiskLevel,
  type TenantRole,
} from "@jarvis/core";
import { CapabilityService } from "../src/services/capabilities/capability-service.js";
import { CapabilityRegistry } from "../src/services/capabilities/capability-registry.js";
import {
  CapabilityDiagnosticsService,
  DIAGNOSTICS_NOT_AVAILABLE,
  NOT_REPORTED,
  UNKNOWN,
} from "../src/services/capabilities/diagnostics-service.js";
import { SharedConnectionAccess } from "../src/services/tenancy/shared-connection-access.js";
import { memoryTenancy, type MemoryTenancy } from "./helpers/shared-access.js";

const OP_ORG = "org-operator";
const OTHER_ORG = "org-other";
const DEPLOYMENT = SHARED_INTEGRATION_CONNECTORS.deployment;

// --- fixtures --------------------------------------------------------------

function tool(id: string, risk: RiskLevel, requiresApproval = false): ITool {
  return {
    id, name: `Name of ${id}`, description: `Tool ${id}`, category: "system", risk, parameters: [],
    requiresApproval, requiredPermissions: ["read"], version: "1.0.0", enabled: true,
    execute: async () => ({ success: true }), validate: () => true,
  } as ITool;
}

const TOOLS: ITool[] = [
  tool("system.status", "READ_ONLY"),
  tool("meta.campaign.pause", "EXTERNAL_SIDE_EFFECT", true),
  tool("gmail.search", "READ_ONLY"), // held by an agent this process did not construct
  tool("n8n.trigger", "EXTERNAL_SIDE_EFFECT", true),
];

const policy = (agentId: string, allowedTools: string[], writesRequireApproval = true): AgentPolicy =>
  ({ agentId, domain: agentId, allowedTools, writesRequireApproval } as unknown as AgentPolicy);

/** `ghost.tool`: a running agent names a tool nobody registered. `browser.navigate`: only an unconstructed agent does. */
const POLICIES: AgentPolicy[] = [
  policy("ops-agent", ["system.status", "ghost.tool", "n8n.trigger"]),
  policy("ads-agent", ["meta.campaign.pause"]),
  policy("mail-agent", ["gmail.search"]),
  policy("browser-agent", ["browser.navigate"]),
];
const REGISTERED = ["ops-agent", "ads-agent"];

function integration(over: Partial<IntegrationView> & { id: string }): IntegrationView {
  return {
    name: over.id, subtitle: "", category: "advertising", configKind: "form",
    connection: "NOT_CONNECTED", health: "NOT_CONNECTED", detail: "Nothing configured.",
    account: null, config: [], configComplete: false, missingConfig: [], permissions: [],
    actions: [], enabledServices: [], usage: null, lastTestedAt: null, lastSuccessfulSyncAt: null,
    lastError: null, effectiveSource: "none", supportedCommands: [], ...over,
  } as IntegrationView;
}

interface Harness {
  service: CapabilityDiagnosticsService;
  tenancy: MemoryTenancy;
  audits: Array<Omit<AuditEntry, "id" | "timestamp">>;
  reportedFor: string[];
  workflowReads: ReturnType<typeof vi.fn>;
  check: ReturnType<typeof vi.fn>;
}

function harness(options: {
  members?: Record<string, TenantRole>;
  owner?: string | null;
  integrations?: (userId: string) => IntegrationView[];
  audit?: "ok" | "fail" | "absent";
  access?: "real" | "absent";
  tenancyOverride?: Partial<{ findConnectorOwner: () => Promise<ConnectorOwnerLookup> }>;
} = {}): Harness {
  const tenancy = memoryTenancy({
    owners: options.owner === null ? {} : { "deployment/capabilities": options.owner ?? OP_ORG },
    members: Object.entries(options.members ?? {}).map(([userId, role]) => ({ userId, tenantId: OP_ORG, role })),
  });
  const reader = options.tenancyOverride
    ? ({ ...tenancy, ...options.tenancyOverride } as typeof tenancy)
    : tenancy;
  const real = new SharedConnectionAccess(reader);
  const check = vi.fn((...args: Parameters<SharedConnectionAccess["check"]>) => real.check(...args));

  const reportedFor: string[] = [];
  const workflowReads = vi.fn(async () => [{ id: "wf-1", userId: "x", name: "SECRET WORKFLOW NAME", isActive: true }]);
  const audits: Array<Omit<AuditEntry, "id" | "timestamp">> = [];

  const toolRegistry = { getAll: () => TOOLS };
  const capabilityService = new CapabilityService({
    toolRegistry,
    integrations: {
      listIntegrations: async (userId: string) => {
        reportedFor.push(userId);
        return options.integrations ? options.integrations(userId) : [];
      },
    },
    allowedToolIds: () => new Set(POLICIES.filter((p) => REGISTERED.includes(p.agentId)).flatMap((p) => [...p.allowedTools])),
  });
  const registry = new CapabilityRegistry({
    tools: toolRegistry,
    agentPolicies: () => POLICIES.filter((p) => REGISTERED.includes(p.agentId)),
    workflows: { listWorkflowsForUser: workflowReads },
  });

  const audit =
    options.audit === "absent"
      ? undefined
      : {
          log: async (entry: Omit<AuditEntry, "id" | "timestamp">) => {
            if (options.audit === "fail") throw new Error("audit store down");
            audits.push(entry);
          },
        };

  const service = new CapabilityDiagnosticsService({
    access: options.access === "absent" ? undefined : { check } as never,
    capabilities: capabilityService,
    catalogue: registry,
    tools: toolRegistry,
    registeredAgentIds: () => REGISTERED,
    declaredPolicies: () => POLICIES,
    audit,
    now: () => new Date("2026-11-24T10:00:00.000Z"),
  });
  return { service, tenancy, audits, reportedFor, workflowReads, check };
}

const OWNER = "user-owner";
const ADMIN = "user-admin";
const MEMBER = "user-member";
const VIEWER = "user-viewer";
const OUTSIDER = "user-outsider";
const ALL = { [OWNER]: "owner", [ADMIN]: "admin", [MEMBER]: "member", [VIEWER]: "viewer" } as Record<string, TenantRole>;

async function allowedData(h: Harness, userId = OWNER) {
  const outcome = await h.service.run(userId, "trace-1");
  if (!outcome.ok) throw new Error(`expected allowed, got ${outcome.code}`);
  return outcome.data;
}

// --- the connector ----------------------------------------------------------

describe("the deployment connector", () => {
  it("is a shared connector the operator command can assign, and is never assigned by itself", () => {
    expect(DEPLOYMENT).toEqual({ providerId: "deployment", connector: "capabilities" });
    expect(SHARED_CONNECTOR_KEYS).toContainEqual(DEPLOYMENT);
    // An empty tenancy owns nothing: no default owner exists in code.
    expect(memoryTenancy().findConnectorOwner("deployment", "capabilities")).resolves.toEqual({ status: "unassigned" });
  });
});

// --- authorization ----------------------------------------------------------

describe("authorization — only the owning Organization's owners and admins", () => {
  it.each([["owner", OWNER], ["admin", ADMIN]])("allows an Organization %s", async (_label, userId) => {
    const h = harness({ members: ALL });
    const outcome = await h.service.run(userId);
    expect(outcome.ok).toBe(true);
  });

  it.each([["member", MEMBER], ["viewer", VIEWER], ["non-member", OUTSIDER]])("refuses a %s with the one fixed sentence", async (_l, userId) => {
    const h = harness({ members: ALL });
    const outcome = await h.service.run(userId);
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE", message: DIAGNOSTICS_NOT_AVAILABLE });
  });

  it("refuses an owner of ANOTHER Organization, even one that owns every other connection", async () => {
    const tenancy = memoryTenancy({
      owners: { ...Object.fromEntries(SHARED_CONNECTOR_KEYS.filter((k) => k.providerId !== "deployment").map((k) => [`${k.providerId}/${k.connector}`, OTHER_ORG])), "deployment/capabilities": OP_ORG },
      members: [{ userId: "boss-of-other", tenantId: OTHER_ORG, role: "owner" }],
    });
    const service = new CapabilityDiagnosticsService({
      access: new SharedConnectionAccess(tenancy),
      capabilities: { report: vi.fn() as never },
      catalogue: { catalogue: vi.fn() as never },
      tools: { getAll: () => TOOLS },
      registeredAgentIds: () => REGISTERED,
      declaredPolicies: () => POLICIES,
      audit: { log: vi.fn() },
    });
    expect(await service.run("boss-of-other")).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE" });
  });

  it("refuses everyone while the connection has no owner (unassigned) and when its owner record is invalid", async () => {
    const unassigned = harness({ members: ALL, owner: null });
    expect(await unassigned.service.run(OWNER)).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE" });

    const invalid = harness({ members: ALL, tenancyOverride: { findConnectorOwner: async () => ({ status: "invalid" }) } });
    expect(await invalid.service.run(OWNER)).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE" });
  });

  it("fails closed, with the fixed 'could not be verified' answer, when the lookup fails or there is no reader", async () => {
    const down = harness({ members: ALL });
    down.tenancy.setFailing(true);
    expect(await down.service.run(OWNER)).toMatchObject({ ok: false, status: 503, code: "AUTHORIZATION_UNAVAILABLE" });

    const absent = harness({ members: ALL, access: "absent" });
    expect(await absent.service.run(OWNER)).toMatchObject({ ok: false, status: 503, code: "AUTHORIZATION_UNAVAILABLE" });

    const blank = harness({ members: ALL });
    expect(await blank.service.run("   ")).toMatchObject({ ok: false, status: 503 });
  });

  it("is not granted by an account-wide role: the service has no role input, and a platform owner with no membership is refused", async () => {
    const h = harness({ members: ALL });
    // `run(userId, traceId?)` — there is nowhere to pass an account role, a tenant or a scope.
    expect(CapabilityDiagnosticsService.prototype.run.length).toBeLessThanOrEqual(2);
    expect(await h.service.run("platform-owner-with-no-membership")).toMatchObject({ ok: false, code: "NOT_AVAILABLE" });
  });

  it("asks the shared check for exactly (user, deployment connector, diagnostics) — the tenant is read, never supplied", async () => {
    const h = harness({ members: ALL });
    await h.service.run(OWNER, "t");
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(h.check).toHaveBeenCalledWith(OWNER, DEPLOYMENT, "diagnostics");
  });

  it("does not name the owning Organization, or say which refusal it was, to anyone it refuses", async () => {
    const h = harness({ members: ALL });
    const answers = await Promise.all([MEMBER, VIEWER, OUTSIDER].map((u) => h.service.run(u)));
    const bodies = answers.map((a) => JSON.stringify(a));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain(OP_ORG);
    expect(bodies[0]).not.toMatch(/owner|admin|member|viewer|organization/i);
  });

  it("reads nothing and records nothing for a refused caller", async () => {
    const h = harness({ members: ALL });
    await h.service.run(MEMBER);
    await h.service.run(OUTSIDER);
    expect(h.reportedFor).toEqual([]);
    expect(h.workflowReads).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });
});

// --- isolation --------------------------------------------------------------

describe("isolation — one operator's own state, no workflow, no other user", () => {
  it("never asks for a workflow, and the response carries none", async () => {
    const h = harness({ members: ALL });
    const data = await allowedData(h);
    expect(h.workflowReads).not.toHaveBeenCalled();
    const text = JSON.stringify(data);
    expect(text).not.toContain("SECRET WORKFLOW NAME");
    expect(text).not.toContain("n8n.workflow:");
    // The runner tool is still listed as a TOOL, which is the deployment's own.
    expect(data.tools.map((t) => t.toolId)).toContain("n8n.trigger");
  });

  it("reads integration state for the requesting operator only, and carries no account identifier", async () => {
    const h = harness({
      members: ALL,
      integrations: (userId) => [
        integration({ id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED", account: { label: `ACCOUNT-OF-${userId}` } as never }),
      ],
    });
    const data = await allowedData(h, ADMIN);
    expect(h.reportedFor).toEqual([ADMIN]);
    const text = JSON.stringify(data);
    expect(text).not.toContain("ACCOUNT-OF-");
    expect(text).not.toContain(OWNER);
    expect(text).not.toContain(ADMIN);
    expect(data.perspective).toMatch(/requesting operator's own/);
  });
});

describe("a failed read", () => {
  it("is its own refusal, records nothing and shows nothing", async () => {
    const h = harness({ members: ALL, integrations: () => { throw new Error("db down: SECRET-DETAIL"); } });
    const outcome = await h.service.run(OWNER);
    expect(outcome).toMatchObject({ ok: false, status: 503, code: "DIAGNOSTICS_UNAVAILABLE" });
    expect(JSON.stringify(outcome)).not.toContain("SECRET-DETAIL");
    expect(h.audits).toEqual([]);
  });
});

// --- content ----------------------------------------------------------------

describe("content — what the code states, and UNKNOWN where it does not", () => {
  it("separates agents that are registered from agents whose policy merely names the tool", async () => {
    const data = await allowedData(harness({ members: ALL }));
    const row = (id: string) => data.tools.find((t) => t.toolId === id)!;
    expect(row("system.status").agents).toEqual({ registered: ["ops-agent"], policyDeclared: ["ops-agent"] });
    expect(row("gmail.search").agents).toEqual({ registered: [], policyDeclared: ["mail-agent"] });
    expect(data.agents).toEqual([
      { agentId: "ads-agent", registered: true, policyToolCount: 1 },
      { agentId: "browser-agent", registered: false, policyToolCount: 1 },
      { agentId: "mail-agent", registered: false, policyToolCount: 1 },
      { agentId: "ops-agent", registered: true, policyToolCount: 3 },
    ]);
  });

  it("reports execution kind, origin, risk and approval from the derivation, UNKNOWN where none was derived", async () => {
    const data = await allowedData(harness({ members: ALL }));
    const row = (id: string) => data.tools.find((t) => t.toolId === id)!;

    expect(row("system.status")).toMatchObject({
      risk: "READ_ONLY",
      execution: { kind: "native", origin: "tool_registry" },
      approval: { required: "not_required", toolDeclaresApproval: false },
      structural: { status: "available", reason: null },
    });
    expect(row("meta.campaign.pause")).toMatchObject({
      risk: "EXTERNAL_SIDE_EFFECT",
      execution: { kind: "native", origin: "tool_registry" },
      approval: { required: "required", toolDeclaresApproval: true },
    });
    // No running agent holds it: structurally unavailable, and the approval rule is not stated.
    expect(row("gmail.search")).toMatchObject({
      execution: { kind: "native" },
      approval: { required: UNKNOWN, toolDeclaresApproval: false },
      structural: { status: "unavailable", reason: "not_granted" },
    });
  });

  it("keeps structural availability apart from the operator's own", async () => {
    const disconnected = await allowedData(harness({ members: ALL }));
    const pause = (d: typeof disconnected) => d.tools.find((t) => t.toolId === "meta.campaign.pause")!;
    expect(pause(disconnected).structural.status).toBe("available");
    expect(pause(disconnected).operator.availability).toBe("NOT_CONFIGURED");
    expect(pause(disconnected).operator.permissionStatus).toBe("NOT_EVALUATED");
    expect(pause(disconnected).operator.requiredAction).toEqual(expect.any(String));

    const connected = await allowedData(harness({
      members: ALL,
      integrations: () => [integration({ id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED" })],
    }));
    expect(pause(connected).structural.status).toBe("available"); // unchanged
    expect(pause(connected).operator).toMatchObject({ availability: "REQUIRES_CONFIRMATION", permissionStatus: "GRANTED", access: "write" });

    const unscoped = await allowedData(harness({
      members: ALL,
      integrations: () => [integration({
        id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED",
        permissions: [{ id: "meta.write", label: "Write", access: "write", granted: false }] as never,
      })],
    }));
    expect(pause(unscoped).operator).toMatchObject({ availability: "PERMISSION_MISSING", permissionStatus: "MISSING" });

    // Ungated: nothing to grant.
    expect(disconnected.tools.find((t) => t.toolId === "system.status")!.operator).toMatchObject({
      availability: "EXECUTABLE", permissionStatus: "NOT_APPLICABLE",
    });
    // A tool the operator's report does not carry says so, rather than guessing.
    expect(disconnected.tools.find((t) => t.toolId === "gmail.search")!.operator).toMatchObject({
      availability: NOT_REPORTED, permissionStatus: UNKNOWN,
    });
  });

  it("lists rejected ids separately and never counts them as registered", async () => {
    const data = await allowedData(harness({ members: ALL }));
    const ids = data.rejected.map((r) => r.id);
    expect(ids).toContain("ghost.tool");
    expect(ids).toContain("browser.navigate");
    expect(data.rejected.find((r) => r.id === "ghost.tool")).toMatchObject({
      reason: "not_registered", declaredBy: ["ops-agent"], heldByRegisteredAgent: true,
    });
    expect(data.rejected.find((r) => r.id === "browser.navigate")).toMatchObject({
      declaredBy: ["browser-agent"], heldByRegisteredAgent: false,
    });
    expect(data.tools.map((t) => t.toolId)).not.toContain("ghost.tool");
    expect(data.tools.map((t) => t.toolId)).not.toContain("browser.navigate");
    expect(data.summary.registeredTools).toBe(TOOLS.length);
    expect(data.summary.rejected).toBe(data.rejected.length);
  });

  it("counts from the live report, without double-counting, and never from remembered numbers", async () => {
    const data = await allowedData(harness({
      members: ALL,
      integrations: () => [integration({ id: "meta", name: "Meta Ads", connection: "CONNECTED", health: "CONNECTED" })],
    }));
    const s = data.summary;
    expect(s.usable).toBe(s.executable + s.requiresConfirmation);
    expect(s.totalCapabilities).toBe(s.executable + s.requiresConfirmation + s.unavailable + s.planned);
    // meta.campaign.pause is the one confirmation-required capability: counted once, inside usable, not in executable.
    expect(s.requiresConfirmation).toBe(
      data.tools.filter((t) => t.operator.availability === "REQUIRES_CONFIRMATION").length
    );
    expect(s.executable).toBe(data.tools.filter((t) => t.operator.availability === "EXECUTABLE").length);
    expect(s.registeredCapabilities).toBe(data.tools.filter((t) => t.operator.availability !== NOT_REPORTED).length);
    expect(s.unknownMetadata).toBe(
      data.tools.filter((t) => t.execution.kind === UNKNOWN || t.approval.required === UNKNOWN || t.structural.status === UNKNOWN || t.operator.availability === NOT_REPORTED).length
    );
    expect(s.unknownMetadata).toBeGreaterThan(0); // gmail.search
    expect(s).not.toMatchObject({ usable: 43 });
  });

  it("states what it does not carry, and the rows hold no stored object, secret or environment value", async () => {
    const data = await allowedData(harness({ members: ALL }));
    expect(data.notExposed.length).toBeGreaterThan(0);
    const allowedKeys = new Set([
      "toolId", "name", "risk", "agents", "execution", "approval", "structural", "operator",
      "registered", "policyDeclared", "kind", "origin", "required", "toolDeclaresApproval",
      "status", "reason", "availability", "permissionStatus", "access", "integration", "requiredAction",
    ]);
    for (const row of data.tools) {
      const walk = (value: unknown): void => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const [k, v] of Object.entries(value)) { expect(allowedKeys.has(k)).toBe(true); walk(v); }
        }
      };
      walk(row);
    }
  });
});

// --- audit ------------------------------------------------------------------

describe("audit — one minimal row, before anything is shown", () => {
  it("records one event with the trace id and counts only", async () => {
    const h = harness({ members: ALL });
    const data = await allowedData(h);
    expect(h.audits).toHaveLength(1);
    const row = h.audits[0]!;
    expect(row).toMatchObject({ userId: OWNER, action: "capabilities.diagnostics", result: "success", traceId: "trace-1" });
    expect(row.metadata).toEqual({ ...data.summary });
    const text = JSON.stringify(row);
    for (const t of data.tools) expect(text).not.toContain(t.toolId);
    expect(text).not.toContain(OP_ORG);
    expect(Object.values(row.metadata ?? {}).every((v) => typeof v === "number")).toBe(true);
  });

  it("refuses to show anything when the row cannot be written, or when there is no audit sink", async () => {
    const failing = harness({ members: ALL, audit: "fail" });
    expect(await failing.service.run(OWNER)).toMatchObject({ ok: false, status: 503, code: "AUDIT_UNAVAILABLE" });
    const absent = harness({ members: ALL, audit: "absent" });
    expect(await absent.service.run(OWNER)).toMatchObject({ ok: false, status: 503, code: "AUDIT_UNAVAILABLE" });
  });
});
