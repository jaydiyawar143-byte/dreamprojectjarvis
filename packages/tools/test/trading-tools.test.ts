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

describe("trading.analyze check_trade", () => {
  // Sixty flat days around 2500, each moving 40 rupees.
  const flat: PriceHistoryPort = {
    daily: async () => ({
      source: "test",
      data: Array.from({ length: 60 }, (_, i) => ({
        date: `day-${i}`,
        open: 2500,
        high: 2520,
        low: 2480,
        close: i % 2 ? 2505 : 2495,
        volume: 1000,
      })),
    }),
  };
  const checker = new TradingAnalysisTool(flat);
  const check = async (params: Record<string, unknown>) => {
    const result = await checker.execute({ action: "check_trade", symbol: "TCS", side: "buy", ...params }, context);
    return result.data as { verdict: string; concerns: string[]; missing: string[]; lossAtStop: number | null };
  };

  it("says a price far from the market is wrong and works out no loss", async () => {
    const data = await check({ entry: 430, stop: 400, quantity: 10 });
    expect(data.verdict).toBe("wrong_price");
    expect(data.lossAtStop).toBeNull();
  });

  it("asks for what the user left out", async () => {
    const data = await check({ entry: 2500 });
    expect(data.verdict).toBe("incomplete");
    expect(data.missing).toEqual(["stop-loss", "quantity", "target"]);
  });

  it("faults a stop inside daily noise and a poor reward", async () => {
    const data = await check({ entry: 2500, stop: 2490, target: 2505, quantity: 10 });
    expect(data.verdict).toBe("problems_found");
    expect(data.concerns).toHaveLength(2);
    expect(data.lossAtStop).toBe(162.5);
  });

  it("faults a stop on the wrong side", async () => {
    const data = await check({ entry: 2500, stop: 2600, quantity: 10, target: 2700 });
    expect(data.concerns.join(" ")).toContain("must be below");
  });

  it("finds no obvious fault in a complete plan", async () => {
    const data = await check({ entry: 2500, stop: 2440, target: 2650, quantity: 10 });
    expect(data.verdict).toBe("no_obvious_problem");
  });

  it("needs a side, and never invents a price", async () => {
    expect((await checker.execute({ action: "check_trade", symbol: "TCS", entry: 2500 }, context)).success).toBe(false);
    const down = await tool.execute({ action: "check_trade", symbol: "TCS", side: "buy", entry: 2500 }, context);
    expect(down.success).toBe(false);
  });
});
