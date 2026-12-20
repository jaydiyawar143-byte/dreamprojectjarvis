import { describe, it, expect } from "vitest";
import { TradingAnalysisTool, type PriceHistoryPort } from "../src/tools/trading-tools.js";

const unavailable: PriceHistoryPort = {
  daily: async () => ({ data: null, source: "test", reason: "no network" }),
};
const tool = new TradingAnalysisTool(unavailable);
const context = { userId: "u1" } as never;

describe("trading.analyze", () => {
  it("is read-only", () => {
    expect(tool.risk).toBe("READ_ONLY");
  });

  it("sizes a position from strings the model may send", async () => {
    const result = await tool.execute(
      { action: "position_size", capital: "1,00,000", riskPct: "1", entry: "500", stop: "480" },
      context
    );
    expect(result.success).toBe(true);
    expect(JSON.stringify(result.data)).toContain('"quantity":40');
  });

  it("never invents a price when history is unavailable", async () => {
    const result = await tool.execute({ action: "technical", symbol: "RELIANCE" }, context);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain("no network");
  });

  it("refuses a missing value, an odd symbol and an unknown action", async () => {
    for (const params of [
      { action: "position_size", capital: 100000 },
      { action: "technical", symbol: "../x" },
      { action: "buy" },
    ]) {
      expect((await tool.execute(params, context)).success).toBe(false);
    }
  });
});

describe("trading.analyze learning_review", () => {
  const history = { daily: async () => ({ data: null, source: "test" }) } as PriceHistoryPort;
  const failing = Array.from({ length: 6 }, () => ({
    analysis: "momentum",
    ok: false,
    at: new Date(),
  }));

  it("reviews the caller's own history, for that caller only, and executes nothing", async () => {
    const asked: string[] = [];
    const reviewer = new TradingAnalysisTool(history, undefined, {
      recentRuns: async (userId) => {
        asked.push(userId);
        return { runs: failing, truncated: false };
      },
    });
    const result = await reviewer.execute({ action: "learning_review" }, { userId: "u7" } as never);
    expect(result.success).toBe(true);
    expect(asked).toEqual(["u7"]);
    const data = result.data as { proposals: Array<{ analysis: string; executed: boolean }> };
    expect(data.proposals).toHaveLength(1);
    expect(data.proposals[0]).toMatchObject({ analysis: "momentum", executed: false });
  });

  it("refuses when there is no port, or when the history cannot be read", async () => {
    const without = new TradingAnalysisTool(history);
    expect((await without.execute({ action: "learning_review" }, context)).success).toBe(false);
    const unreadable = new TradingAnalysisTool(history, undefined, { recentRuns: async () => null });
    const result = await unreadable.execute({ action: "learning_review" }, context);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain("nothing to review");
  });
});
