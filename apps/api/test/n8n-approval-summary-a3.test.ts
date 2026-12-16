// A3 — what a person is shown before approving an n8n.trigger.

import { describe, it, expect } from "vitest";
import { n8nApprovalBinding } from "@jarvis/core";
import { buildApprovalSummary } from "../src/services/approval-summary.js";
import { clientApproval } from "../src/services/client-views.js";

const binding = n8nApprovalBinding({
  id: "wf-1",
  name: "Daily report https://evil.example/x",
  webhookPath: "secret-path-abc",
  tenantId: "org-1",
  instanceKey: "0123456789abcdef0123456789abcdef",
  libraryVersionId: "v7",
});
const params = { workflowId: "wf-1", payload: { recipient: "someone@example.com", apiKey: "sk-secret-value" } };

describe("A3 — n8n.trigger approval summary", () => {
  it("names the approved destination", () => {
    const summary = buildApprovalSummary("n8n.trigger", params, binding);
    const lines = Object.fromEntries(summary.detailLines.map((l) => [l.label, l.value]));

    expect(summary.actionSummary).toContain("Daily report");
    // The sentence claims nothing a card might not show.
    expect(summary.actionSummary).not.toMatch(/shown|below/i);
    expect(summary.targetResource).toContain("Daily report");
    expect(lines["Workflow id"]).toBe("wf-1");
    expect(lines.Version).toBe("v7");
    expect(lines.Connection).toBe("0123456789ab");
    expect(lines["Payload field names (from the request, not verified)"]).toBe('"recipient", "apiKey"');
  });

  it("shows no webhook path, link or payload value", () => {
    const text = JSON.stringify(buildApprovalSummary("n8n.trigger", params, binding));
    expect(text).not.toContain("secret-path-abc");
    // Not even in part: a short webhook path could be guessed from its hash.
    expect(text).not.toContain(binding.destinationHash.slice(0, 8));
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("someone@example.com");
    expect(text).not.toContain("sk-secret-value");
  });

  it("never sends the stored binding to a client", () => {
    const shown = clientApproval({
      id: "a1",
      userId: "user-1",
      toolId: "n8n.trigger",
      action: "execute",
      params,
      binding,
      status: "pending",
      expiresAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    expect(shown).not.toHaveProperty("binding");
    expect(JSON.stringify(shown)).not.toContain(binding.destinationHash);
  });

  it("says so when no destination was recorded", () => {
    const summary = buildApprovalSummary("n8n.trigger", params);
    expect(summary.actionSummary).toMatch(/no recorded destination/);
    expect(JSON.stringify(summary)).not.toContain("sk-secret-value");
  });
});
