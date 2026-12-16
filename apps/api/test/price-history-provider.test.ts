import { describe, it, expect } from "vitest";
import { parseYahooChart } from "../src/services/providers/price-history-provider.js";

describe("price history parsing", () => {
  it("dates sessions in IST and skips empty rows", () => {
    const candles = parseYahooChart({
      chart: {
        result: [
          {
            // 2026-12-14 18:30 UTC is 2026-12-15 00:00 IST.
            timestamp: [1797273000, 1797359400],
            indicators: {
              quote: [{ open: [1, null], high: [2, null], low: [0.5, null], close: [1.5, null], volume: [10, null] }],
            },
          },
        ],
      },
    });
    expect(candles).toEqual([{ date: "2026-12-15", open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }]);
  });

  it("returns nothing for an unexpected body", () => {
    expect(parseYahooChart({})).toEqual([]);
  });
});
