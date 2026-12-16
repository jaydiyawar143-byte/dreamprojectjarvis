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
