import { describe, expect, it } from "vitest";
import { MARKETING_SKILL_TOOL_IDS } from "@jarvis/core";
import { rankAgentCandidates } from "../src/agent-router.js";
import { AGENT_IDS, AGENT_POLICIES } from "../src/agent-policy.js";
import { guidesOffered, marketingPrompt } from "../src/agents/marketing-agent.js";

const top = (message: string) => rankAgentCandidates(message)[0]!.agentId;
const GUIDE = MARKETING_SKILL_TOOL_IDS[0]!;

describe("the marketing guides", () => {
  it("are held by the marketing agent alone", () => {
    const holders = Object.values(AGENT_POLICIES).filter((p) => p.allowedTools.includes(GUIDE)).map((p) => p.agentId);
    expect(holders).toEqual([AGENT_IDS.marketing]);
  });

  it("are mentioned in the prompt only when the tool was offered", () => {
    expect(marketingPrompt({ publishing: false, guides: true })).toContain("=== WRITING GUIDES ===");
    expect(marketingPrompt({ publishing: false })).not.toContain("WRITING GUIDES");
    expect(guidesOffered([{ name: "marketing-skill-guide", description: "", parameters: {} }])).toBe(true);
    expect(guidesOffered([])).toBe(false);
  });
});

describe("a request to write content reaches them", () => {
  it.each([
    "Instagram ke liye 5 post likho",
    "write a reel script for my agency",
    "reel ideas do",
    "carousel banao digital marketing tips par",
    "video ke liye 5 hooks likho",
    "ad copy for a dentist client",
    "ad copy banao facebook ke liye",
    "Facebook ads ke liye headline likho",
    "is copy ko edit karo",
    "Write landing page copy for Digital One Box",
  ])("%s", (message) => expect(top(message)).toBe(AGENT_IDS.marketing));

  it.each<[string, string]>([
    ["Copy this Meta campaign", AGENT_IDS.metaAds],
    ["Meta ads ki performance batao", AGENT_IDS.metaAds],
    ["Pause my Facebook ad", AGENT_IDS.metaAds],
    ["send me a copy of the invoice", AGENT_IDS.general],
    ["How did the Instagram ads do?", AGENT_IDS.metaAds],
  ])("and leaves this where it was: %s", (message, expected) => expect(top(message)).toBe(expected));
});
