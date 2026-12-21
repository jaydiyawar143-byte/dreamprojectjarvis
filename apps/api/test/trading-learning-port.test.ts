import { describe, it, expect } from "vitest";
import type { AuditEntry, AuditQueryFilters } from "@jarvis/core";
import { createTradingLearningPort } from "../src/services/providers/trading-learning-port.js";

const row = (over: Partial<AuditEntry>): AuditEntry => ({
  id: "a",
  timestamp: new Date("2026-12-19T10:00:00Z"),
  userId: "u1",
  toolId: "trading.analyze",
  action: "tool.execute",
  parameters: { action: "momentum" },
  result: "success",
  ...over,
});

describe("trading learning port", () => {
  it("asks for this user's trading rows only, one past the limit", async () => {
    const seen: AuditQueryFilters[] = [];
    const port = createTradingLearningPort({ query: async (f) => (seen.push(f), []) });
    await port.recentRuns("u1", new Date("2026-11-20T00:00:00Z"), 500);
    expect(seen[0]).toMatchObject({ userId: "u1", toolId: "trading.analyze", limit: 501 });
  });

  it("keeps only finished runs, and never a pasted value", async () => {
    const secret = "INFY,500,1450\nTCS,20,3900";
    const port = createTradingLearningPort({
      query: async () => [
        row({ parameters: { action: "run", skill: "portfolio-review", data: secret, symbols: "INFY" } }),
        row({ result: "failure", parameters: { action: "momentum", symbols: "RELIANCE" } }),
        row({ result: "rejected" }),
        row({ result: "pending" }),
        row({ action: "approval.created" }),
        row({ parameters: { action: "learning_review" } }),
        row({ parameters: { action: "my salary is 90 lakh" } }),
      ],
    });
    const out = await port.recentRuns("u1", new Date(0), 500);
    expect(out).not.toBeNull();
    expect(out!.runs.map((r) => [r.analysis, r.ok])).toEqual([
      ["run:portfolio-review", true],
      ["momentum", false],
    ]);
    expect(JSON.stringify(out)).not.toMatch(/INFY|RELIANCE|salary|TCS/);
  });

  it("says the history was cut when it is longer than the limit", async () => {
    const rows = Array.from({ length: 4 }, () => row({}));
    const port = createTradingLearningPort({ query: async () => rows });
    const out = await port.recentRuns("u1", new Date(0), 3);
    expect(out!.truncated).toBe(true);
    expect(out!.runs).toHaveLength(3);
  });

  it("returns null, not an empty history, when the read fails", async () => {
    const port = createTradingLearningPort({
      query: async () => {
        throw new Error("db down");
      },
    });
    expect(await port.recentRuns("u1", new Date(0), 500)).toBeNull();
  });
});
