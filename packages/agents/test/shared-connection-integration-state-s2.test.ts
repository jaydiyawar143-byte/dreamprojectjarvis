// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — the two agents that look a tool up past the
// executor, and the orchestrator that hands them their registry.
//
// The Meta Ads agent runs `meta.accounts` and `meta.campaigns`, and the Google
// Ads agent runs `google.accounts`, directly from their registry view to preload
// account context. `ToolExecutor`'s gate never sees those calls (UEE-0 pins them
// as the only direct calls). The protection is therefore in the VIEW: when the
// user's integration switch is off or unverifiable, the orchestrator withholds
// the tool, `get` answers undefined, and the agent says why instead of calling.
//
// Named `shared-connection-*` so CI's existing step for that slice selects it.
//
// REAL: the orchestrator, the agents, the scoped registry, the agent policies.
// DOUBLES: the model, the tools (spies — "reached a provider" means "its spy was
// called"), the executor, and the state gate (a map of user -> integration ->
// verdict, mutable between turns).
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  integrationDisabledReason,
  integrationStateUnavailableReason,
  type ITool,
  type ToolAccessGate,
} from "@jarvis/core";
import { integrationStateTargetOf } from "@jarvis/core";
import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { scopedToolRegistry } from "../src/agent-policy.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";
import { GoogleAdsAgent } from "../src/agents/google-ads-agent.js";
import { MetaAdsAgent } from "../src/agents/meta-ads-agent.js";
import {
  FakePermissionChecker,
  RecordingAuditLogger,
  RecordingToolExecutor,
  ScriptedAIProvider,
  fakeTool,
  sessionFor,
  toolRegistryOf,
} from "./helpers/sprint6-harness.js";

type Verdict = "enabled" | "disabled" | "unavailable" | "throws";

/** A state gate whose answers are data, mutable between turns, and which records every question. */
function stateGate() {
  const verdicts = new Map<string, Verdict>();
  const asked: Array<{ toolId: string; userId: string }> = [];
  const gate: ToolAccessGate = {
    async check({ toolId, userId }) {
      asked.push({ toolId, userId });
      const integration = integrationStateTargetOf(toolId);
      if (!integration) return { allowed: true };
      const verdict = verdicts.get(`${userId}|${integration}`) ?? "enabled";
      if (verdict === "throws") throw new Error("state store down");
      if (verdict === "disabled") return { allowed: false, reason: integrationDisabledReason(integration) };
      if (verdict === "unavailable") return { allowed: false, reason: integrationStateUnavailableReason(integration) };
      return { allowed: true };
    },
  };
  return { gate, asked, set: (userId: string, integration: string, verdict: Verdict) => verdicts.set(`${userId}|${integration}`, verdict) };
}

describe("scopedToolRegistry withholds what it is told to", () => {
  const tools = [fakeTool({ id: "meta.accounts" }), fakeTool({ id: "meta.insights" }), fakeTool({ id: "n8n.trigger" })];
  const base = toolRegistryOf(tools);

  it("answers undefined for a withheld id and omits it from getAll, leaving the rest", () => {
    const scoped = scopedToolRegistry(base, ["meta.accounts", "meta.insights"], new Set(["meta.accounts"]));
    expect(scoped.get("meta.accounts")).toBeUndefined();
    expect(scoped.get("meta.insights")?.id).toBe("meta.insights");
    expect(scoped.getAll().map((t) => t.id)).toEqual(["meta.insights"]);
  });

  it("withholds under the model's sanitized spelling as well", () => {
    const scoped = scopedToolRegistry(base, ["meta.accounts"], new Set(["meta.accounts"]));
    expect(scoped.get("meta-accounts")).toBeUndefined();
  });

  it("behaves exactly as before with no third argument, or an empty set", () => {
    for (const scoped of [scopedToolRegistry(base, ["meta.accounts"]), scopedToolRegistry(base, ["meta.accounts"], new Set())]) {
      expect(scoped.get("meta.accounts")?.id).toBe("meta.accounts");
      expect(scoped.getAll().map((t) => t.id)).toEqual(["meta.accounts"]);
    }
  });

  it("never widens: a withheld id outside the allowlist stays outside it", () => {
    const scoped = scopedToolRegistry(base, ["meta.insights"], new Set(["n8n.trigger"]));
    expect(scoped.get("n8n.trigger")).toBeUndefined();
    expect(scoped.getAll().map((t) => t.id)).toEqual(["meta.insights"]);
  });
});

describe("the direct lookups of the Meta Ads and Google Ads agents", () => {
  let provider: ScriptedAIProvider;
  let metaAccounts: ReturnType<typeof vi.fn>;
  let metaCampaigns: ReturnType<typeof vi.fn>;
  let googleAccounts: ReturnType<typeof vi.fn>;
  let tools: ITool[];
  let state: ReturnType<typeof stateGate>;

  const ACCOUNT = { accountId: "act_100", name: "Acme Ads", currency: "USD", timezoneName: "UTC", accountStatus: 1 };

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    state = stateGate();
    metaAccounts = vi.fn(async () => ({ success: true, data: { accounts: [ACCOUNT] } }));
    metaCampaigns = vi.fn(async () => ({ success: true, data: { campaigns: [] } }));
    googleAccounts = vi.fn(async () => ({ success: true, data: { accounts: [{ customerId: "123-456-7890", name: "Acme" }] } }));
    tools = [
      fakeTool({ id: "meta.accounts", execute: metaAccounts }),
      fakeTool({ id: "meta.campaigns", execute: metaCampaigns }),
      fakeTool({ id: "meta.insights" }),
      fakeTool({ id: "google.accounts", execute: googleAccounts }),
      fakeTool({ id: "google.campaigns" }),
      fakeTool({ id: "google.insights" }),
    ];
  });

  function orchestrator(options: { stateGate?: ToolAccessGate | null; accessGate?: ToolAccessGate } = {}) {
    const registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new MetaAdsAgent({ provider }));
    registry.register(new GoogleAdsAgent({ provider }));
    const registryOfTools = toolRegistryOf(tools);
    return new Orchestrator(registry, new RecordingToolExecutor(registryOfTools), new RecordingAuditLogger(), {
      toolRegistry: registryOfTools,
      permissionChecker: new FakePermissionChecker(),
      ...(options.stateGate === null ? {} : { integrationStateGate: (options.stateGate ?? state.gate) }),
      ...(options.accessGate ? { accessGate: options.accessGate } : {}),
    });
  }

  const askMeta = (o: Orchestrator, userId = "user-1") =>
    o.process({ message: "Meta campaign check karo", conversationHistory: [] }, sessionFor(userId));
  const askGoogle = (o: Orchestrator, userId = "user-1") =>
    o.process({ message: "Google Ads campaign analyze karo", conversationHistory: [] }, sessionFor(userId));

  it("still preloads the Meta account when the switch is on", async () => {
    await askMeta(orchestrator());
    expect(metaAccounts).toHaveBeenCalledTimes(1);
    expect(provider.lastSystemPrompt()).toContain("act_100");
  });

  it("reaches no provider when Meta is switched off, and says so instead of 'not authorized'", async () => {
    state.set("user-1", "meta", "disabled");
    await askMeta(orchestrator());
    expect(metaAccounts).not.toHaveBeenCalled();
    expect(metaCampaigns).not.toHaveBeenCalled();
    const prompt = provider.lastSystemPrompt();
    expect(prompt).toContain(integrationDisabledReason("meta"));
    expect(prompt).not.toContain("No Meta accounts currently authorized");
  });

  it("reaches no provider when Google Ads is switched off, and says so instead of 'not connected'", async () => {
    state.set("user-1", "google", "disabled");
    await askGoogle(orchestrator());
    expect(googleAccounts).not.toHaveBeenCalled();
    const prompt = provider.lastSystemPrompt();
    expect(prompt).toContain(integrationDisabledReason("google"));
    expect(prompt).not.toContain("No Google Ads account is currently connected");
  });

  it("fails closed when the state could not be verified — the sentence says so, no provider is reached", async () => {
    state.set("user-1", "meta", "unavailable");
    await askMeta(orchestrator());
    expect(metaAccounts).not.toHaveBeenCalled();
    expect(provider.lastSystemPrompt()).toContain(integrationStateUnavailableReason("meta"));
  });

  it("fails closed when the state gate itself throws", async () => {
    state.set("user-1", "meta", "throws");
    await askMeta(orchestrator());
    expect(metaAccounts).not.toHaveBeenCalled();
    expect(metaCampaigns).not.toHaveBeenCalled();
    expect(provider.lastSystemPrompt()).toContain(integrationStateUnavailableReason("meta"));
  });

  it("reads the switch again every turn: off, then on, then off", async () => {
    const o = orchestrator();
    state.set("user-1", "meta", "disabled");
    await askMeta(o);
    expect(metaAccounts).toHaveBeenCalledTimes(0);

    state.set("user-1", "meta", "enabled");
    await askMeta(o);
    expect(metaAccounts).toHaveBeenCalledTimes(1);
    expect(provider.lastSystemPrompt()).toContain("act_100");

    state.set("user-1", "meta", "disabled");
    await askMeta(o);
    expect(metaAccounts).toHaveBeenCalledTimes(1);
    expect(provider.lastSystemPrompt()).toContain(integrationDisabledReason("meta"));
  });

  it("asks once per integration per turn, not once per tool", async () => {
    await askMeta(orchestrator());
    const metaQuestions = state.asked.filter((q) => integrationStateTargetOf(q.toolId) === "meta");
    expect(metaQuestions).toHaveLength(1);
    expect(metaQuestions[0]!.userId).toBe("user-1");
  });

  it("isolates users: Alice's switch does not take Bob's Meta account away", async () => {
    const o = orchestrator();
    state.set("alice", "meta", "disabled");
    await askMeta(o, "alice");
    expect(metaAccounts).not.toHaveBeenCalled();
    await askMeta(o, "bob");
    expect(metaAccounts).toHaveBeenCalledTimes(1);
  });

  it("does not let another integration's switch withhold Meta", async () => {
    state.set("user-1", "whatsapp", "disabled");
    state.set("user-1", "google", "disabled");
    await askMeta(orchestrator());
    expect(metaAccounts).toHaveBeenCalledTimes(1);
  });

  it("withholds only on a STATE refusal: a role or ownership refusal by the access gate removes nothing", async () => {
    const accessGate: ToolAccessGate = { check: vi.fn(async () => ({ allowed: false as const, reason: "Meta Ads is not available to your account." })) };
    await askMeta(orchestrator({ accessGate }));
    expect(metaAccounts).toHaveBeenCalledTimes(1);
  });

  it("withholds nothing when no state gate is configured: behaviour is as before", async () => {
    state.set("user-1", "meta", "disabled");
    await askMeta(orchestrator({ stateGate: null }));
    expect(metaAccounts).toHaveBeenCalledTimes(1);
  });

  it("asks at most once per integration even for the general assistant, whose allowlist spans several", async () => {
    await orchestrator().process({ message: "Hello JARVIS", conversationHistory: [] }, sessionFor("user-1"));
    const integrations = state.asked.map((q) => integrationStateTargetOf(q.toolId));
    expect(integrations.every((i) => i !== null)).toBe(true);
    expect(new Set(integrations).size).toBe(integrations.length);
  });

  it("hides a switched-off integration's tools from the general assistant's view too", async () => {
    state.set("user-1", "meta", "disabled");
    await orchestrator().process({ message: "Hello JARVIS", conversationHistory: [] }, sessionFor("user-1"));
    expect(metaAccounts).not.toHaveBeenCalled();
  });
});
