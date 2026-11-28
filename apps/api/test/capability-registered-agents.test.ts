// ---------------------------------------------------------------------------
// Capability counts follow the agents REGISTERED in this process.
//
// CapabilityService used to take the tools every compiled-in agent policy
// allows. An agent with a policy but no registration (the browser agent while
// BROWSER_ENABLED is off, the automation agent without n8n) holds nothing, so a
// tool only it allows can be triggered by no conversation, and counting it as
// EXECUTABLE overstated what JARVIS can do. The set is now derived from the
// registered agents, read when a report is built, so an agent registered after
// the service was constructed still counts.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import type { AgentPolicy, ITool, RiskLevel } from "@jarvis/core";
import { CapabilityService, allowedToolIdsOfRegisteredAgents } from "../src/services/capabilities/capability-service.js";

function tool(id: string, risk: RiskLevel): ITool {
  return {
    id, name: id, description: `Tool ${id}`, category: "system", risk, parameters: [],
    requiresApproval: false, requiredPermissions: ["read"], version: "1.0.0", enabled: true,
    execute: async () => ({ success: true }), validate: () => true,
  } as ITool;
}

/** Ungated tools (no integration behind them), so availability depends on risk alone. */
const TOOLS = [
  tool("system.status", "READ_ONLY"),
  tool("time.now", "READ_ONLY"),
  tool("weather.current", "READ_ONLY"),
  tool("market.quote", "READ_ONLY"),
];

function agents(registered: Array<{ id: string; allowed: string[] }>, policiesOnly: Array<{ id: string; allowed: string[] }> = []) {
  const policies = new Map<string, AgentPolicy>();
  for (const a of [...registered, ...policiesOnly]) {
    policies.set(a.id, { agentId: a.id, allowedTools: a.allowed } as unknown as AgentPolicy);
  }
  const live = [...registered];
  return {
    register(a: { id: string; allowed: string[] }) {
      policies.set(a.id, { agentId: a.id, allowedTools: a.allowed } as unknown as AgentPolicy);
      live.push(a);
    },
    getAll: () => live.map((a) => ({ id: a.id })),
    getPolicy: (id: string) => policies.get(id),
  };
}

function service(allowedToolIds: ConstructorParameters<typeof CapabilityService>[0]["allowedToolIds"]) {
  return new CapabilityService({
    toolRegistry: { getAll: () => TOOLS },
    integrations: { listIntegrations: async () => [] },
    allowedToolIds,
  });
}

const registeredIds = (report: Awaited<ReturnType<CapabilityService["report"]>>) =>
  report.capabilities.filter((c) => c.registered).map((c) => c.id).sort();

describe("capability counts — registered agents only", () => {
  it("does not count a tool that only an unregistered agent allows", async () => {
    // "browser-agent" has a policy but is not registered in this process.
    const registry = agents(
      [{ id: "general", allowed: ["system.status", "time.now"] }],
      [{ id: "browser-agent", allowed: ["weather.current"] }]
    );
    const report = await service(() => allowedToolIdsOfRegisteredAgents(registry)).report("user-1");

    expect(registeredIds(report)).toEqual(["system.status", "time.now"]);
    expect(report.capabilities.some((c) => c.id === "weather.current")).toBe(false);
    expect(report.summary.executable).toBe(2);
  });

  it("keeps counting every tool a registered agent allows, with the same classification", async () => {
    const registry = agents([
      { id: "general", allowed: ["system.status", "time.now"] },
      { id: "location", allowed: ["weather.current", "market.quote"] },
    ]);
    const report = await service(() => allowedToolIdsOfRegisteredAgents(registry)).report("user-1");

    expect(registeredIds(report)).toEqual(["market.quote", "system.status", "time.now", "weather.current"]);
    for (const c of report.capabilities.filter((x) => x.registered)) expect(c.availability).toBe("EXECUTABLE");
    expect(report.summary.executable).toBe(4);
    expect(report.summary.requiresConfirmation).toBe(0);
  });

  it("reads the registered agents when the report is built, not when the service is", async () => {
    const registry = agents([{ id: "general", allowed: ["system.status"] }]);
    const svc = service(() => allowedToolIdsOfRegisteredAgents(registry));

    expect(registeredIds(await svc.report("user-1"))).toEqual(["system.status"]);
    registry.register({ id: "location", allowed: ["weather.current"] });
    expect(registeredIds(await svc.report("user-1"))).toEqual(["system.status", "weather.current"]);
  });

  it("before any agent is registered, nothing is reachable and nothing is counted", async () => {
    const report = await service(() => allowedToolIdsOfRegisteredAgents(null)).report("user-1");
    expect(registeredIds(report)).toEqual([]);
    expect(report.summary.executable).toBe(0);
  });

  it("an agent registered with no policy grants nothing", async () => {
    const registry = agents([{ id: "general", allowed: ["system.status"] }]);
    const noPolicy = { getAll: () => [...registry.getAll(), { id: "rogue" }], getPolicy: registry.getPolicy };
    expect([...allowedToolIdsOfRegisteredAgents(noPolicy)]).toEqual(["system.status"]);
  });

  it("a fixed set still works as before", async () => {
    const report = await service(new Set(["time.now"])).report("user-1");
    expect(registeredIds(report)).toEqual(["time.now"]);
  });
});
