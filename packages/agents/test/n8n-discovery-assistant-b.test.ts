// ---------------------------------------------------------------------------
// n8n Phase B — the assistant, end to end through the orchestrator.
//
// A scripted model drives the REAL discovery tool, the REAL trigger tool and the
// REAL orchestrator. What is under test is not the model's judgement but what
// the system puts in front of it and what it lets through:
//
//   - a request about a workflow reaches the agent that holds the tools;
//   - the model is handed the real list, the real mapping and the real states;
//   - an ambiguous request and a missing input come back as questions;
//   - an unconfigured n8n is reported as that, with no workflow named;
//   - running anything is `n8n.trigger`, which stops at an approval holding the
//     exact workflow and payload — and nothing is transmitted before it;
//   - the provider is reachable from nowhere the model can call.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";
import {
  N8N_DISCOVERY_MESSAGES,
  UNKNOWN_INPUT_CONTRACT,
  type N8nDiscoveryResult,
  type N8nInputContract,
  type N8nWorkflowSummary,
} from "@jarvis/core";
import { InMemoryN8nRepository, MockN8nProvider, N8nListWorkflowsTool, N8nTriggerWorkflowTool, mockKeyDeriver } from "@jarvis/tools";
import { Orchestrator, REFUSAL_RECOVERY_MESSAGE } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { AGENT_IDS, AGENT_POLICIES, isToolAllowed } from "../src/agent-policy.js";
import { rankAgentCandidates } from "../src/agent-router.js";
import { AutomationAgent } from "../src/agents/automation-agent.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";
import {
  FakePermissionChecker,
  RecordingAuditLogger,
  RecordingToolExecutor,
  ScriptedAIProvider,
  sessionFor,
  toolRegistryOf,
} from "./helpers/sprint6-harness.js";

const CONNECTION = { kind: "customer_owned" as const, ref: "deployment" };
const summary = (workflowId: string, name: string, inputs: N8nInputContract = UNKNOWN_INPUT_CONTRACT, active = true): N8nWorkflowSummary => ({
  workflowId,
  name,
  active,
  description: null,
  trigger: "webhook",
  inputs,
});

const invoiceContract: N8nInputContract = {
  source: "declared",
  fields: [
    { name: "email", type: "string", required: true },
    { name: "amount", type: "number", required: true },
  ],
};

const WORKFLOWS = [
  summary("w-report", "Daily sales report"),
  summary("w-digest", "Weekly marketing digest"),
  summary("w-invoice", "Invoice reminder", invoiceContract),
  summary("w-sales-a", "Sales forecast"),
];

describe("the assistant and n8n discovery", () => {
  let provider: ScriptedAIProvider;
  let audit: RecordingAuditLogger;
  let executor: RecordingToolExecutor;
  let registry: AgentRegistry;
  let repo: InMemoryN8nRepository;
  let n8n: MockN8nProvider;
  let discoveryAsked: string[];
  let discovery: N8nDiscoveryResult;
  let pending: Array<{ toolId: string; params: Record<string, unknown> }>;
  let tools: ReturnType<typeof toolRegistryOf>;

  const listing = (): N8nDiscoveryResult => ({ state: "WORKFLOWS_AVAILABLE", connection: CONNECTION, message: N8N_DISCOVERY_MESSAGES.WORKFLOWS_AVAILABLE, workflows: WORKFLOWS, total: WORKFLOWS.length, truncated: false });

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    audit = new RecordingAuditLogger();
    discoveryAsked = [];
    pending = [];
    discovery = listing();
    repo = new InMemoryN8nRepository();
    repo.workflows = WORKFLOWS.map((w) => ({ id: w.workflowId, userId: "user-1", name: w.name, webhookPath: `path-${w.workflowId}`, isActive: w.active, createdAt: new Date() }));
    n8n = new MockN8nProvider();

    tools = toolRegistryOf([
      new N8nListWorkflowsTool({ discover: async (userId) => (discoveryAsked.push(userId), discovery) }),
      new N8nTriggerWorkflowTool(n8n, repo, mockKeyDeriver),
    ]);
    executor = new RecordingToolExecutor(tools);

    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new AutomationAgent({ provider }));
  });

  const orchestrator = () =>
    new Orchestrator(registry, executor, audit, {
      toolRegistry: tools,
      permissionChecker: new FakePermissionChecker(),
      pendingActionService: {
        async createPendingAction(input: { toolId: string; action: string; params: Record<string, unknown>; riskLevel: string }) {
          pending.push({ toolId: input.toolId, params: input.params });
          return {
            pendingAction: { id: "pa-1", toolId: input.toolId, action: input.action, params: input.params, riskLevel: input.riskLevel, state: "WAITING_CONFIRMATION", approvalId: "ap-1", expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: new Date().toISOString(), summary: "Approval requested" },
            message: "Approval requested. Confirm to proceed.",
          };
        },
      } as never,
    });

  const send = (message: string, userId = "user-1") => orchestrator().process({ message, conversationId: "c-n8n-b", stream: false }, sessionFor(userId));
  const lastToolMessages = () => provider.requests[provider.requests.length - 1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");

  // -------------------------------------------------------------------------

  it("sends a request about a workflow to the agent that can run one, and not to the general assistant", () => {
    for (const message of ["Run the Daily sales report workflow now", "which n8n workflows do I have?", "trigger my invoice automation"]) {
      expect(rankAgentCandidates(message)[0]!.agentId, message).toBe(AGENT_IDS.automation);
    }
  });

  it("gives discovery to both agents, and the trigger to the automation agent alone", () => {
    expect(isToolAllowed("n8n.workflows.list", AGENT_POLICIES[AGENT_IDS.automation]!.allowedTools)).toBe(true);
    expect(isToolAllowed("n8n.workflows.list", AGENT_POLICIES[AGENT_IDS.general]!.allowedTools)).toBe(true);
    expect(isToolAllowed("n8n.trigger", AGENT_POLICIES[AGENT_IDS.automation]!.allowedTools)).toBe(true);
    expect(isToolAllowed("n8n.trigger", AGENT_POLICIES[AGENT_IDS.general]!.allowedTools)).toBe(false);
  });

  it("an unambiguous request: the model is shown a MATCH on the real list, and a run stops at an approval holding the exact payload", async () => {
    provider.pushToolCall("n8n.workflows.list", { request: "run the marketing digest workflow" }, "l1");
    provider.pushToolCall("n8n.trigger", { workflowId: "w-digest", payload: { week: 47 } }, "t1");
    provider.pushText("I have prepared that for your approval.");

    const res = await send("Run the marketing digest workflow now");

    expect(res.success).toBe(true);
    expect(res.data?.agentId).toBe(AGENT_IDS.automation);

    // Round 2 carried the real mapping: one workflow, by its real id.
    const sawMapping = provider.requests[1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(sawMapping).toContain('"outcome": "match"');
    expect(sawMapping).toContain("w-digest");

    // The run itself is an approval, bound to exactly that workflow and payload.
    expect(pending).toEqual([{ toolId: "n8n.trigger", params: { workflowId: "w-digest", payload: { week: 47 } } }]);
    // Discovery ran through the executor; the trigger did NOT, and nothing reached n8n.
    expect(executor.toolIds()).toEqual(["n8n.workflows.list"]);
    expect(n8n.triggered).toHaveLength(0);
    expect(repo.executions).toHaveLength(0);
  });

  it("an ambiguous request: the model is told to ASK, and nothing is run", async () => {
    provider.pushToolCall("n8n.workflows.list", { request: "run the sales one" }, "l1");
    provider.pushText("Did you mean the Daily sales report or the Sales forecast?");

    const res = await send("Run the sales workflow");

    expect(res.success).toBe(true);
    const shown = lastToolMessages();
    expect(shown).toContain('"outcome": "ambiguous"');
    expect(shown).toMatch(/Ask the user which one they mean/);
    expect(shown).toContain("w-report");
    expect(shown).toContain("w-sales-a");
    expect(pending).toEqual([]);
    expect(n8n.triggered).toHaveLength(0);
  });

  it("a request nothing fits: the model is told so, and no workflow outside the list can be named", async () => {
    provider.pushToolCall("n8n.workflows.list", { request: "book me a flight to Goa" }, "l1");
    provider.pushText("None of your workflows does that.");

    await send("Run the flight booking workflow");

    const shown = lastToolMessages();
    expect(shown).toContain('"outcome": "none"');
    expect(shown).toMatch(/not in the list/);
    // Every workflow it can name is one that is really in the list.
    expect(shown).toContain('"candidates": []');
    expect(shown).not.toContain("w-flight");
  });

  it("missing inputs: a declared contract names exactly what is still needed, before any approval", async () => {
    provider.pushToolCall("n8n.workflows.list", { workflowId: "w-invoice", payload: { email: "a@b.test" } }, "l1");
    provider.pushText("What amount should the reminder mention?");

    await send("Run the invoice reminder workflow for a@b.test");

    const shown = lastToolMessages();
    expect(shown).toContain('"missing": [');
    expect(shown).toContain("amount");
    expect(shown).toContain('missing required field \\"amount\\"');
    expect(pending).toEqual([]);
    expect(repo.executions).toHaveLength(0);
  });

  it("an UNKNOWN contract is reported as unknown, with the instruction to ask the user and invent nothing", async () => {
    provider.pushToolCall("n8n.workflows.list", {}, "l1");
    provider.pushText("What would you like me to send to it?");

    await send("List my n8n workflows");

    const shown = lastToolMessages();
    expect(shown).toContain('"source": "unknown"');
    expect(shown).toMatch(/publishes no request schema/);
    expect(shown).toMatch(/do not add or rename any/);
  });

  it("n8n not set up: the model is told exactly that, and given no workflow to name", async () => {
    discovery = { state: "NOT_CONFIGURED", connection: CONNECTION, message: "ignored" };
    provider.pushToolCall("n8n.workflows.list", { request: "daily report" }, "l1");
    provider.pushText("n8n is not set up here.");

    await send("Run the daily report workflow");

    const shown = lastToolMessages();
    expect(shown).toContain('"state": "NOT_CONFIGURED"');
    expect(shown).toContain(N8N_DISCOVERY_MESSAGES.NOT_CONFIGURED);
    expect(shown).not.toContain("w-report");
    expect(shown).not.toContain('"workflows"');
  });

  it("a failed read reaches the model as a FAILURE, never as an empty list", async () => {
    discovery = { state: "DISCOVERY_FAILED", connection: CONNECTION, message: "x" };
    provider.pushToolCall("n8n.workflows.list", {}, "l1");
    provider.pushText("I could not read your workflows.");

    await send("Which n8n workflows do I have?");

    const shown = lastToolMessages();
    expect(shown).toContain("DATA_RETRIEVAL_FAILED");
    expect(shown).not.toContain("NO_WORKFLOWS");
  });

  it("whatever the model puts in the parameters, discovery is for the session's user", async () => {
    provider.pushToolCall("n8n.workflows.list", { userId: "someone-else", tenantId: "t-9", connectionId: "c-9" }, "l1");
    provider.pushText("Done.");

    await send("List my n8n workflows", "user-7");

    expect(discoveryAsked).toEqual(["user-7"]);
  });

  it("an inactive workflow is shown as inactive, and a mapping onto it says it cannot run", async () => {
    discovery = { ...listing(), workflows: [summary("w-old", "Old payroll export", UNKNOWN_INPUT_CONTRACT, false)], total: 1 } as N8nDiscoveryResult;
    provider.pushToolCall("n8n.workflows.list", { request: "old payroll export" }, "l1");
    provider.pushText("That workflow is inactive.");

    await send("Run the old payroll export workflow");

    const shown = lastToolMessages();
    expect(shown).toContain('"outcome": "inactive_only"');
    expect(shown).toMatch(/inactive and cannot be run/);
  });

  it("there is no way for the model to reach n8n except n8n.trigger through the executor and an approval", async () => {
    // A model that tries every shape of direct call gets only refusals.
    provider.pushToolCall("n8n.triggerDirect", { url: "https://n8n.internal/webhook/x" }, "d1");
    provider.pushText("I cannot do that.");

    await send("Run the Daily sales report workflow now");

    expect(n8n.triggered).toHaveLength(0);
    expect(repo.executions).toHaveLength(0);
    expect(audit.byAction("agent.tool_denied")).toHaveLength(1);
    // And no tool the agent holds takes a URL, a path, a user or a connection.
    for (const id of AGENT_POLICIES[AGENT_IDS.automation]!.allowedTools.filter((t) => t.startsWith("n8n."))) {
      const names = (tools.get(id)?.parameters ?? []).map((p) => p.name);
      for (const forbidden of ["url", "webhookPath", "userId", "tenantId", "organizationId", "connectionId", "baseUrl"]) expect(names, `${id}.${forbidden}`).not.toContain(forbidden);
    }
  });

  it("a model that keeps asking for a refused run is stopped, with nothing sent (recovery preserved)", async () => {
    for (let i = 0; i < 6; i++) provider.pushToolCall("n8n.trigger", { workflowId: "w-report", payload: {} }, `t${i}`);

    const res = await send("My daily report workflow is great.");

    expect(res.success).toBe(true);
    expect(res.data?.message).toBe(REFUSAL_RECOVERY_MESSAGE);
    expect(provider.requests.length).toBeLessThanOrEqual(2);
    expect(n8n.triggered).toHaveLength(0);
    expect(pending).toEqual([]);
  });

  it("another account's request is answered for that account only", async () => {
    provider.pushToolCall("n8n.workflows.list", {}, "l1");
    provider.pushText("Here you go.");
    await send("List my n8n workflows", "user-2");
    expect(discoveryAsked).toEqual(["user-2"]);
  });
});
