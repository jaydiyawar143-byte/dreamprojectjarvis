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

  it.each([
    "meri aane wali market events batao",
    "is hafte ke market events kya hain",
    "upcoming market events",
    "market ke events batao",
  ])("sends %s to the general assistant alone", (message) => {
    expect(rankAgentCandidates(message).map((c) => c.domain)).toEqual(["general"]);
  });

  it.each([
    "new IPO ke bare me batao",
    "upcoming IPOs kaunse hain",
    "is hafte kaunsa SME IPO open hai",
    "what are the new IPOs this week",
  ])("sends %s to the general assistant alone", (message) => {
    expect(rankAgentCandidates(message).map((c) => c.domain)).toEqual(["general"]);
  });

  it.each(["Balaghat se Gondia ka route dikhao", "market ke paas events kahan hain", "events near the market"])(
    "leaves %s with the location agent",
    (message) => {
      expect(rankAgentCandidates(message)[0]!.domain).toBe("location");
    },
  );
});
