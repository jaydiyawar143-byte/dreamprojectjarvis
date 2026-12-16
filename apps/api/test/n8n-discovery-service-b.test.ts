// ---------------------------------------------------------------------------
// n8n Phase B — the discovery service over the deployment's connection, as the
// API composes it.
//
// What is pinned: every state is reachable and distinct; a failed read is never
// an empty list; one account never sees another's workflows; the answer is the
// same shape whether the connection is a customer's own instance or (later) a
// hosted one; the service makes no request to n8n and carries nothing secret;
// and capability reporting follows the real connection state.
//
// No n8n, no database and no .env: the environment is passed in as an object,
// the repository is a fake.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  N8N_DISCOVERY_MESSAGES,
  UNKNOWN_INPUT_CONTRACT,
  type IntegrationView,
  type ITool,
  type N8nInputContract,
} from "@jarvis/core";
import { N8nListWorkflowsTool } from "@jarvis/tools";
import {
  DeploymentN8nConnectionProvider,
  N8nDiscoveryService,
  type N8nConnectionProvider,
  type N8nConnectionStanding,
} from "../src/services/n8n-discovery-service.js";
import { CapabilityService } from "../src/services/capabilities/capability-service.js";

const KEY = "N8N-API-KEY-VALUE-1234567890";
const CALLBACK = "N8N-CALLBACK-VALUE-0987654321";
const VALID_ENV = { N8N_BASE_URL: "https://n8n.customer.example", N8N_API_KEY: KEY, N8N_CALLBACK_SECRET: CALLBACK };

type Row = { id: string; userId: string; name: string; isActive: boolean };
function repoOf(rows: Row[], options: { fail?: boolean } = {}) {
  const asked: string[] = [];
  return {
    asked,
    reader: {
      async listWorkflowsForUser(userId: string) {
        asked.push(userId);
        if (options.fail) throw new Error("connect ECONNREFUSED postgres://u:pw@db/x");
        // Phase B.2 — bound to the connection the standing below names.
        const bound = { tenantId: "org", instanceKey: "inst1", libraryVersionId: "v1", metadataVersionId: "v1" };
        return rows.filter((r) => r.userId === userId).map(({ userId: _u, ...rest }) => ({ ...bound, ...rest }));
      },
    },
  };
}

const standing = (over: Partial<N8nConnectionStanding> = {}): N8nConnectionProvider => ({
  standingFor: async () => ({
    connection: { kind: "customer_owned", ref: "deployment" },
    config: "VALID",
    reachability: "UNKNOWN",
    access: "ALLOWED",
    scope: { tenantId: "org", instanceKey: "inst1" },
    ...over,
  }),
});

const rows: Row[] = [
  { id: "a-1", userId: "user-a", name: "Daily report", isActive: true },
  { id: "a-2", userId: "user-a", name: "Invoice reminder", isActive: false },
  { id: "b-1", userId: "user-b", name: "Bob's secret automation", isActive: true },
];

describe("the deployment's connection, as a customer-owned connection", () => {
  // Permission itself is pinned in n8n-workflow-metadata-b1; here the caller is allowed.
  const access = { check: async () => ({ allowed: true as const, tenantId: "org", role: "owner" as const }) };
  const stand = (env: NodeJS.ProcessEnv, probe?: () => Promise<boolean>) =>
    new DeploymentN8nConnectionProvider({ env, access, ...(probe ? { probe } : {}) }).standingFor("user-a");

  it("is NOT_CONFIGURED with nothing set", async () => {
    expect(await stand({})).toMatchObject({ config: "NOT_CONFIGURED", access: "ALLOWED", connection: { kind: "customer_owned", ref: "deployment" } });
  });

  it("is INVALID for incomplete or unusable settings, by the one validator everything else uses", async () => {
    expect((await stand({ N8N_BASE_URL: VALID_ENV.N8N_BASE_URL })).config).toBe("INVALID"); // partial
    expect((await stand({ N8N_BASE_URL: VALID_ENV.N8N_BASE_URL, N8N_API_KEY: KEY })).config).toBe("INVALID"); // no callback secret
    expect((await stand({ ...VALID_ENV, N8N_BASE_URL: "n8n-without-scheme.test" })).config).toBe("INVALID"); // unusable URL
  });

  it("is VALID for a complete, valid configuration", async () => {
    expect((await stand(VALID_ENV)).config).toBe("VALID");
  });

  it("checks reachability only for a usable configuration, and keeps it apart from validity", async () => {
    const probe = vi.fn(async () => false);
    expect((await stand({}, probe)).reachability).toBe("UNKNOWN");
    expect((await stand({ N8N_BASE_URL: "x" }, probe)).reachability).toBe("UNKNOWN");
    expect(probe).not.toHaveBeenCalled();
    expect(await stand(VALID_ENV, probe)).toMatchObject({ config: "VALID", reachability: "UNREACHABLE" });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("carries no URL, key or secret in what it returns", async () => {
    const shown = JSON.stringify(await stand(VALID_ENV));
    for (const secret of [KEY, CALLBACK, "customer.example", "https://"]) expect(shown).not.toContain(secret);
  });
});

describe("the service: every state is its own answer", () => {
  const discover = (connections: N8nConnectionProvider, reader = repoOf(rows).reader, userId = "user-a") =>
    new N8nDiscoveryService({ connections, workflows: reader, }).discover(userId, { limit: 50 });

  it("WORKFLOWS_AVAILABLE for a caller who has some — only their own, sorted, with active status", async () => {
    const result = await discover(standing());
    expect(result).toMatchObject({ state: "WORKFLOWS_AVAILABLE", total: 2, truncated: false });
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(result.workflows.map((w) => [w.workflowId, w.name, w.active])).toEqual([
      ["a-1", "Daily report", true],
      ["a-2", "Invoice reminder", false],
    ]);
    expect(result.workflows.every((w) => w.inputs.source === "unknown" && w.trigger === "webhook" && w.description === null)).toBe(true);
  });

  it("NO_WORKFLOWS when the read succeeded with none", async () => {
    expect(await discover(standing(), repoOf(rows).reader, "user-with-none")).toMatchObject({ state: "NO_WORKFLOWS", workflows: [], total: 0 });
  });

  it("NOT_CONFIGURED, INVALID_CONFIGURATION, UNAVAILABLE and PERMISSION_DENIED — each with a fixed sentence, and none lists anything", async () => {
    const cases: Array<[Partial<N8nConnectionStanding>, string]> = [
      [{ config: "NOT_CONFIGURED" }, "NOT_CONFIGURED"],
      [{ config: "INVALID" }, "INVALID_CONFIGURATION"],
      [{ reachability: "UNREACHABLE" }, "UNAVAILABLE"],
      [{ access: "DENIED" }, "PERMISSION_DENIED"],
    ];
    for (const [over, state] of cases) {
      const reader = repoOf(rows);
      const result = await discover(standing(over), reader.reader);
      expect(result.state, state).toBe(state);
      expect(result.message).toBe(N8N_DISCOVERY_MESSAGES[state as keyof typeof N8N_DISCOVERY_MESSAGES]);
      expect(result).not.toHaveProperty("workflows");
      expect(reader.asked, `${state} must not read the caller's workflows`).toEqual([]);
    }
  });

  it("answers PERMISSION_DENIED before saying how n8n is configured", async () => {
    const result = await discover(standing({ access: "DENIED", config: "NOT_CONFIGURED" }));
    expect(result.state).toBe("PERMISSION_DENIED");
  });

  it("an unreachable connection is not offered as runnable, even though workflows are registered", async () => {
    const result = await discover(standing({ reachability: "UNREACHABLE" }));
    expect(result.state).toBe("UNAVAILABLE");
  });

  it("a FAILED read is DISCOVERY_FAILED — never NO_WORKFLOWS — and the database's words stay out", async () => {
    const result = await discover(standing(), repoOf(rows, { fail: true }).reader);
    expect(result.state).toBe("DISCOVERY_FAILED");
    expect(JSON.stringify(result)).not.toContain("postgres://");
    expect(result).not.toHaveProperty("workflows");
  });

  it("a standing that cannot be read is DISCOVERY_FAILED too — not 'allowed', not 'denied'", async () => {
    const result = await discover({ standingFor: async () => Promise.reject(new Error("tenant store unreachable")) });
    expect(result.state).toBe("DISCOVERY_FAILED");
  });
});

describe("the service: bounded, and isolated between accounts", () => {
  it("bounds the list at 50, reports the true total and says it was cut", async () => {
    const many: Row[] = Array.from({ length: 120 }, (_, i) => ({ id: `m-${String(i).padStart(3, "0")}`, userId: "user-a", name: `Workflow ${String(i).padStart(3, "0")}`, isActive: true }));
    const service = new N8nDiscoveryService({ connections: standing(), workflows: repoOf(many).reader });

    const full = await service.discover("user-a", { limit: 9999 });
    if (full.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(full.workflows).toHaveLength(50);
    expect(full).toMatchObject({ total: 120, truncated: true });

    const small = await service.discover("user-a", { limit: 5 });
    if (small.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(small.workflows).toHaveLength(5);
    expect(small.truncated).toBe(true);
    expect((await service.discover("user-a", { limit: 0 })).state).toBe("WORKFLOWS_AVAILABLE"); // a nonsensical limit is bounded, not an error
  });

  it("never returns another account's workflow, and asks the store only for the caller", async () => {
    const reader = repoOf(rows);
    const service = new N8nDiscoveryService({ connections: standing(), workflows: reader.reader });

    const a = await service.discover("user-a", { limit: 50 });
    const b = await service.discover("user-b", { limit: 50 });
    expect(JSON.stringify(a)).not.toContain("Bob's secret automation");
    expect(JSON.stringify(a)).not.toContain("b-1");
    expect(JSON.stringify(b)).not.toContain("Daily report");
    expect(reader.asked).toEqual(["user-a", "user-b"]);
  });

  it("the tool built over it asks for the SESSION's user, whatever the model sends", async () => {
    const reader = repoOf(rows);
    const tool = new N8nListWorkflowsTool(new N8nDiscoveryService({ connections: standing(), workflows: reader.reader }));
    const result = await tool.execute({ userId: "user-b", tenantId: "t-1" }, { userId: "user-a", traceId: "t" } as never);
    expect(reader.asked).toEqual(["user-a"]);
    expect(JSON.stringify(result)).not.toContain("Bob's secret automation");
  });
});

describe("the service: a declared contract, and honesty about an unknown one", () => {
  const declared: N8nInputContract = { source: "declared", fields: [{ name: "email", type: "string", required: true }] };

  it("passes a declared contract through, per workflow", async () => {
    const service = new N8nDiscoveryService({
      connections: standing(),
      workflows: repoOf(rows).reader,
      contracts: { contractFor: async (_u, workflowId) => (workflowId === "a-1" ? declared : UNKNOWN_INPUT_CONTRACT) },
    });
    const result = await service.discover("user-a", { limit: 50 });
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(result.workflows.map((w) => w.inputs)).toEqual([declared, UNKNOWN_INPUT_CONTRACT]);
  });

  it("lists a workflow with its inputs UNKNOWN when its contract cannot be read — it invents none", async () => {
    const service = new N8nDiscoveryService({
      connections: standing(),
      workflows: repoOf(rows).reader,
      contracts: { contractFor: async () => Promise.reject(new Error("contract store down")) },
    });
    const result = await service.discover("user-a", { limit: 50 });
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(result.workflows.every((w) => w.inputs.source === "unknown")).toBe(true);
  });

  it("is unknown for a row that declares nothing", async () => {
    const service = new N8nDiscoveryService({ connections: standing(), workflows: repoOf(rows).reader });
    const result = await service.discover("user-a", { limit: 50 });
    if (result.state !== "WORKFLOWS_AVAILABLE") throw new Error("state");
    expect(result.workflows.map((w) => w.inputs)).toEqual([UNKNOWN_INPUT_CONTRACT, UNKNOWN_INPUT_CONTRACT]);
  });
});

describe("hosting independence", () => {
  it("answers the same way for a hosted connection — only the connection reference differs", async () => {
    const hosted: N8nConnectionProvider = {
      standingFor: async () => ({ connection: { kind: "managed", ref: "managed:tenant-42" }, config: "VALID", reachability: "REACHABLE", access: "ALLOWED", scope: { tenantId: "org", instanceKey: "inst1" } }),
    };
    const own = await new N8nDiscoveryService({ connections: standing(), workflows: repoOf(rows).reader }).discover("user-a", { limit: 50 });
    const managed = await new N8nDiscoveryService({ connections: hosted, workflows: repoOf(rows).reader }).discover("user-a", { limit: 50 });

    expect(own.connection).toEqual({ kind: "customer_owned", ref: "deployment" });
    expect(managed.connection).toEqual({ kind: "managed", ref: "managed:tenant-42" });
    expect({ ...managed, connection: own.connection }).toEqual(own);
  });

  it("the service holds no n8n client, no URL and no HTTP of its own: it can only call the check it is given", () => {
    const source = readFileSync(new URL("../src/services/n8n-discovery-service.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/createN8nProvider|createN8nConfig|triggerWorkflow|fetch\(|N8N_BASE_URL|process\.env/);
  });

  it("the container registers discovery on every deployment, over the one provider seam, and hands the trigger the contract source", () => {
    const source = readFileSync(new URL("../src/services/container.ts", import.meta.url), "utf8");
    const registration = source.indexOf("new N8nListWorkflowsTool(");
    const gate = source.indexOf("if (isN8nConfigured()) {", registration);
    expect(registration).toBeGreaterThan(-1);
    expect(registration).toBeLessThan(gate); // before, so it exists when n8n is NOT configured
    expect(source).toContain("new DeploymentN8nConnectionProvider(");
    expect(source).toContain("storedInputContracts(n8nRepo)");
    expect(source.match(/new N8nListWorkflowsTool\(/g)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Capability reporting follows the real connection
// ---------------------------------------------------------------------------

describe("capability discovery reports the real n8n state", () => {
  const tool = (id: string): ITool =>
    ({ id, name: id, description: `Tool ${id}`, category: "integration", risk: "READ_ONLY", parameters: [], requiresApproval: false, requiredPermissions: ["read"], version: "1.0.0", enabled: true, execute: async () => ({ success: true }), validate: () => true }) as unknown as ITool;

  const n8n = (over: Partial<IntegrationView>): IntegrationView =>
    ({
      id: "n8n", name: "n8n Automations", subtitle: "", category: "automation", configKind: "server-managed", connection: "NOT_CONNECTED", health: "CONFIG_REQUIRED",
      detail: "Not configured.", account: null, config: [], configComplete: false, missingConfig: [], permissions: [], actions: [], enabledServices: [], usage: null,
      lastTestedAt: null, lastSuccessfulSyncAt: null, lastError: null, effectiveSource: "none", supportedCommands: [], ...over,
    }) as IntegrationView;

  const report = async (integration: IntegrationView) => {
    const tools = [tool("n8n.workflows.list")];
    const service = new CapabilityService({ toolRegistry: { getAll: () => tools }, integrations: { listIntegrations: async () => [integration] }, allowedToolIds: new Set(tools.map((t) => t.id)) });
    return (await service.report("u1")).capabilities.find((c) => c.id === "n8n.workflows.list")!;
  };

  it("is labelled in the user's words", async () => {
    expect((await report(n8n({}))).label).toBe("See which n8n workflows you can run");
  });

  it("is NOT available while n8n is not set up, or only partly set up", async () => {
    expect((await report(n8n({ connection: "NOT_CONNECTED" }))).availability).toBe("NOT_CONNECTED");
    expect((await report(n8n({ connection: "PARTIAL", missingConfig: ["callbackSecret"] }))).availability).toBe("NOT_CONNECTED");
  });

  it("is available once n8n is connected", async () => {
    expect((await report(n8n({ connection: "CONNECTED", health: "UNVERIFIED", configComplete: true }))).availability).toBe("EXECUTABLE");
  });

  it("is switched off when the integration is", async () => {
    expect((await report(n8n({ connection: "DISABLED" }))).availability).toBe("DISABLED");
  });
});
