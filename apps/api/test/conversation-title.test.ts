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

import { cleanModelTitle, generateConversationTitle } from "../src/services/conversation-title.js";

describe("cleanModelTitle", () => {
  it("strips quotes, labels and trailing punctuation", () => {
    expect(cleanModelTitle('"Active agents ki ginti".')).toBe("Active agents ki ginti");
    expect(cleanModelTitle("Title: SBI breakout levels\nextra")).toBe("SBI breakout levels");
  });
  it("rejects empty or tiny output", () => {
    expect(cleanModelTitle("")).toBeNull();
    expect(cleanModelTitle(" . ")).toBeNull();
    expect(cleanModelTitle(null)).toBeNull();
  });
});

describe("generateConversationTitle", () => {
  it("returns the model's cleaned title", async () => {
    const model = { complete: async () => ({ message: { content: "Agents ka status check" } }) };
    await expect(generateConversationTitle(model, { user: "kitne agents active hai", assistant: "46 active" })).resolves.toBe(
      "Agents ka status check"
    );
  });
  it("returns null when the model fails, so the caller keeps its fallback", async () => {
    const model = { complete: async () => { throw new Error("down"); } };
    await expect(generateConversationTitle(model, { user: "a b c", assistant: "d" })).resolves.toBeNull();
  });
  it("gives up after the timeout", async () => {
    const model = {
      complete: (req: { signal?: AbortSignal }) =>
        new Promise<never>((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    await expect(generateConversationTitle(model, { user: "a b c", assistant: "d" }, 20)).resolves.toBeNull();
  });
});
