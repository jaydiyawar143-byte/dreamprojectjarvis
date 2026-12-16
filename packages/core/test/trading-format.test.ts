import { describe, expect, it } from "vitest";
import { formatTradingResult } from "../src/trading-format.js";
import { positionSize, riskReward, technicalSnapshot, tradeCharges } from "../src/trading.js";

const candles = Array.from({ length: 260 }, (_, i) => ({
  date: `day-${i}`,
  open: 100 + i / 3,
  high: 102 + i / 3,
  low: 99 + i / 3,
  close: 101 + i / 3,
  volume: 1000,
}));

describe("formatTradingResult", () => {
  it("renders every trading action as rounded text, not JSON", () => {
    const results = [
      { symbol: "TCS", exchange: "NSE", ...technicalSnapshot(candles) },
      positionSize({ capital: 100000, riskPct: 1, entry: 500, stop: 480 }),
      riskReward({ entry: 500, stop: 480, target: 560 }),
      tradeCharges({ segment: "delivery", broker: "zerodha", exchange: "NSE", buy: 500, sell: 560, quantity: 40 }),
    ];
    for (const result of results) {
      const text = formatTradingResult(result)!;
      expect(text).not.toMatch(/[{}"]|n\/a|undefined|\.\d{3}/);
    }
  });

  it("leaves other tool results alone", () => {
    expect(formatTradingResult({ status: 200 })).toBeNull();
    expect(formatTradingResult("text")).toBeNull();
  });
});
