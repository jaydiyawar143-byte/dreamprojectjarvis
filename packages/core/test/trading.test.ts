import { describe, it, expect } from "vitest";
import reference from "./fixtures/trading-reference.json";
import {
  positionSize,
  riskReward,
  technicalSnapshot,
  tradeCharges,
  type TradeChargesInput,
} from "../src/trading.js";

// The reference values were produced by the Python source these functions were
// ported from (claude-trading-skills-india, commit b62336d).
describe("trading maths", () => {
  it("matches the reference charges for every broker, segment and exchange", () => {
    for (const row of reference.charges) {
      const got = tradeCharges(row.in as TradeChargesInput);
      expect(got.totalCharges).toBeCloseTo(row.total, 6);
      expect(got.netPnl).toBeCloseTo(row.net, 6);
    }
  });

  it("matches the reference position sizes", () => {
    for (const row of reference.sizes) expect(positionSize(row.in).quantity).toBe(row.qty);
  });

  it("matches the reference indicators", () => {
    const got = technicalSnapshot(reference.candles);
    for (const [key, value] of Object.entries(reference.ta)) {
      expect(got[key as keyof typeof reference.ta]).toBeCloseTo(value, 6);
    }
  });

  it("separates the risk budget from the loss at the stop and says why it was capped", () => {
    const got = positionSize({ capital: 100000, riskPct: 1, entry: 500, stop: 480 });
    expect(got).toMatchObject({ quantity: 40, quantityByRisk: 47, riskBudget: 1000, riskAmount: 850 });
    expect(got.explanation).toContain("20% per-stock limit");
  });

  it("refuses inputs that cannot be traded", () => {
    expect(() => positionSize({ capital: 100000, riskPct: 1, entry: 500, stop: 500 })).toThrow();
    expect(() => riskReward({ entry: 100, stop: 90, target: 95 })).toThrow();
    expect(() => technicalSnapshot(reference.candles.slice(0, 10))).toThrow();
  });
});
