import { describe, expect, it } from "vitest";
import { MARKETING_SKILL_TOOL_IDS, type ConversationMessage } from "@jarvis/core";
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

describe("a request with no topic", () => {
  it("is answered with a question first, with or without the guides", () => {
    for (const guides of [true, false]) {
      const prompt = marketingPrompt({ publishing: false, guides });
      expect(prompt).toContain("do not write anything yet and call no tool");
      expect(prompt).toContain("Use the word 'topic' and a question mark");
    }
  });

  const history = (question: string, request = "Instagram ke liye 5 post likho") =>
    [
      { role: "user", content: request },
      { role: "assistant", content: question },
    ] as ConversationMessage[];
  const QUESTION = "Kis topic par posts chahiye, kiske liye, aur tone kaisa ho?";
  const after = (message: string, past = history(QUESTION)) => rankAgentCandidates(message, past)[0]!.agentId;

  it.each([
    "real estate, first-time buyers, friendly",
    "Facebook ads tips for dentists",
    "tum hi batao",
    "website design, small businesses",
  ])("keeps the answer with the agent that asked: %s", (message) => expect(after(message)).toBe(AGENT_IDS.marketing));

  it.each<[string, string]>([
    ["aaj mausam kaisa hai", AGENT_IDS.general],
    ["Meta ads ki performance batao", AGENT_IDS.metaAds],
  ])("lets a new request go where it belongs: %s", (message, expected) => expect(after(message)).toBe(expected));

  it("holds only right after that question", () => {
    expect(after("real estate", history("Ye rahe 5 posts."))).toBe(AGENT_IDS.general);
    expect(after("real estate", history("Kis topic par essay chahiye?", "ek essay likho"))).toBe(AGENT_IDS.general);
    expect(after("real estate", [])).toBe(AGENT_IDS.general);
  });
});
