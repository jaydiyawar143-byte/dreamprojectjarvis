import { describe, expect, it } from "vitest";
import { rankAgentCandidates } from "../src/agent-router.js";

describe("trading routing", () => {
  it.each([
    "NIFTY ka market regime batao",
    "NIFTY ki next expiry dates batao",
    "built-in stock screens dikhao",
    "Sensex ka trend kya hai",
  ])("sends %s to the general assistant alone", (message) => {
    expect(rankAgentCandidates(message).map((c) => c.domain)).toEqual(["general"]);
  });

  it("leaves a map request with the location agent", () => {
    expect(rankAgentCandidates("Balaghat se Gondia ka route dikhao")[0]!.domain).toBe("location");
  });
});
