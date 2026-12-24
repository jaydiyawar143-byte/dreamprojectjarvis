import { describe, expect, it } from "vitest";
import { currentDateBlock } from "../src/temporal-context.js";

describe("the model is told which zone a spoken time is in", () => {
  it("names the zone, its offset and the local time", () => {
    const block = currentDateBlock(new Date("2026-12-24T20:00:00Z"));
    expect(block).toContain("Asia/Kolkata");
    expect(block).toContain("+05:30");
    // Already the 25th where the user is.
    expect(block).toContain("2026-12-25 01:30");
  });
});
