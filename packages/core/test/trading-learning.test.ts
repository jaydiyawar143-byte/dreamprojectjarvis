import { describe, it, expect } from "vitest";
import {
  LEARNING_MIN_RUNS,
  analysisOf,
  reviewTradingRuns,
  type TradingRunFact,
} from "../src/trading-learning.js";

const now = new Date("2026-12-20T10:00:00Z");
const day = 24 * 60 * 60 * 1000;
const runs = (analysis: string, ok: boolean, n: number, ageDays = 1): TradingRunFact[] =>
  Array.from({ length: n }, () => ({ analysis, ok, at: new Date(now.getTime() - ageDays * day) }));

describe("analysisOf", () => {
  it("names an action word, and a run by its skill", () => {
    expect(analysisOf({ action: "momentum", symbols: "INFY,TCS" })).toBe("momentum");
    expect(analysisOf({ action: "run", skill: "portfolio-review", data: "symbol,qty\nINFY,10" })).toBe(
      "run:portfolio-review"
    );
    expect(analysisOf({ action: "backtest-lab:run" })).toBe("backtest-lab");
  });

  it("refuses anything that is not a plain name", () => {
    expect(analysisOf({ action: "run", skill: "x; rm -rf /" })).toBeNull();
    expect(analysisOf({ action: "my salary is 90 lakh" })).toBeNull();
    expect(analysisOf({})).toBeNull();
    expect(analysisOf(undefined)).toBeNull();
  });
});

describe("reviewTradingRuns", () => {
  it("proposes nothing from a small sample", () => {
    const review = reviewTradingRuns(runs("momentum", false, LEARNING_MIN_RUNS - 1), { now });
    expect(review.proposals).toEqual([]);
    expect(review.note).toMatch(/No analysis has failed often enough/);
  });

  it("proposes for an analysis that keeps failing, strongest first", () => {
    const review = reviewTradingRuns(
      [
        ...runs("momentum", false, 4),
        ...runs("momentum", true, 2),
        ...runs("breakout", false, 3),
        ...runs("breakout", true, 3),
        ...runs("technical", true, 20),
      ],
      { now }
    );
    expect(review.proposals.map((p) => [p.analysis, p.runs, p.failures, p.strength])).toEqual([
      ["momentum", 6, 4, "strong"],
      ["breakout", 6, 3, "strong"],
    ]);
    expect(review.proposals.every((p) => p.executed === false)).toBe(true);
    expect(review.proposals[0]!.finding).toBe("momentum failed 4 of 6 times in the last 30 days (67%).");
  });

  it("marks a milder failure rate weak", () => {
    const review = reviewTradingRuns([...runs("greeks", false, 3), ...runs("greeks", true, 4)], { now });
    expect(review.proposals[0]).toMatchObject({ analysis: "greeks", strength: "weak" });
  });

  it("ignores runs outside the window and in the future", () => {
    const review = reviewTradingRuns(
      [...runs("momentum", false, 10, 45), ...runs("momentum", false, 10, -2)],
      { now }
    );
    expect(review.runsConsidered).toBe(0);
    expect(review.note).toMatch(/no trading analyses/);
  });

  it("gives run:<skill> its own advice and says when the history was cut", () => {
    const review = reviewTradingRuns(runs("run:portfolio-review", false, 6), { now, truncated: true });
    expect(review.truncated).toBe(true);
    expect(review.proposals[0]!.suggestion).toMatch(/SKILL\.md/);
  });
});
