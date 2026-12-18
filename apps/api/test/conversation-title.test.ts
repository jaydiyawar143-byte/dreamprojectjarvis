import { describe, expect, it } from "vitest";
import { titleFromMessage } from "../src/services/conversation-title.js";

describe("titleFromMessage", () => {
  it("uses the first sentence and capitalises it", () => {
    expect(titleFromMessage("write a follow-up email to Dhruv. Keep it short")).toBe("Write a follow-up email to Dhruv");
  });
  it("drops greeting filler", () => {
    expect(titleFromMessage("hey jarvis, please summarise today's leads")).toBe("Summarise today's leads");
  });
  it("shortens long messages on a word boundary", () => {
    const t = titleFromMessage("plan the whole new year goa trip with six people including stays and travel and food")!;
    expect(t.length).toBeLessThanOrEqual(49);
    expect(t.endsWith("…")).toBe(true);
  });
  it("returns null when there is nothing to name it after", () => {
    expect(titleFromMessage("  ok ")).toBeNull();
    expect(titleFromMessage("hi")).toBeNull();
  });
});
