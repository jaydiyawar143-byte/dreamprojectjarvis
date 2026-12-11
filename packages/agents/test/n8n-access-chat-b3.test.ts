// n8n Phase B.3 — the sentences about workflow access: which agent takes them,
// which tools it holds, and whether a change is read as asked for.
import { describe, expect, it } from "vitest";
import { N8N_ACCESS_TOOL_IDS } from "@jarvis/core";
import { AGENT_IDS, AGENT_POLICIES, isToolAllowed } from "../src/agent-policy.js";
import { rankAgentCandidates } from "../src/agent-router.js";
import { classifyWriteIntent } from "../src/write-intent-gate.js";

describe("chat about workflow access", () => {
  it("reaches the automation agent", () => {
    for (const message of [
      "Show me the workflows available in my n8n account.",
      "Add my New Lead Follow-up workflow to my JARVIS automations.",
      "I want access to the New Lead Follow-up workflow.",
      "Show my pending automation access requests.",
      "Which automations can I currently use?",
      "Show pending workflow access requests.",
      "Approve the New Lead Follow-up workflow access request for Priya.",
      "Revoke Priya's access to the workflow.",
    ]) {
      expect(rankAgentCandidates(message)[0]!.agentId, message).toBe(AGENT_IDS.automation);
    }
  });

  it("gives the access tools to the automation agent alone", () => {
    for (const toolId of Object.values(N8N_ACCESS_TOOL_IDS)) {
      for (const policy of Object.values(AGENT_POLICIES)) {
        expect(isToolAllowed(toolId, policy.allowedTools), `${policy.agentId} ${toolId}`).toBe(policy.agentId === AGENT_IDS.automation);
      }
    }
  });

  it("reads an instruction about access as asked for", () => {
    for (const message of [
      "Add my New Lead Follow-up workflow to my JARVIS automations.",
      "I want access to the New Lead Follow-up workflow.",
      "Request access to the weekly report automation",
      "Approve the New Lead Follow-up access request for this employee.",
      "Reject Priya's workflow access request",
      "Revoke this employee's access to the workflow.",
    ]) {
      expect(classifyWriteIntent(message), message).toEqual({ verdict: "ACTION" });
    }
  });

  it("does not read a question or a statement about access as an instruction", () => {
    for (const message of [
      "Show pending workflow access requests.",
      "Which automations can I currently use?",
      "Priya has access to the workflow.",
      "How do I revoke access to a workflow?",
      "Maybe revoke the workflow access later",
      "The access request was rejected",
    ]) {
      expect(classifyWriteIntent(message).verdict, message).not.toBe("ACTION");
    }
  });
});
