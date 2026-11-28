// ---------------------------------------------------------------------------
// Phase 1E — what a "draft" is, and is not.
//
// There is no persisted Meta proposal. The campaign workspace stores a name,
// objective, brief, channels, dates, status and linked Meta ids, and nothing
// else; `meta.campaign.create` writes to Meta, behind approval, PAUSED. A model
// that is not told so describes a proposal it wrote in chat as "saved". These
// tests pin the words that stop it, and that no persistence handler exists for
// a proposal.
// ---------------------------------------------------------------------------

import fs from "fs";
import { describe, expect, it } from "vitest";
import { MarketingCampaignCreateTool, MetaCreateCampaignTool } from "@jarvis/tools";

const agentSource = fs.readFileSync(new URL("../../../packages/agents/src/agents/meta-ads-agent.ts", import.meta.url), "utf8");

describe("a Meta proposal in conversation is never described as persisted", () => {
  it("the Meta agent separates conversation, workspace, external campaign and spending", () => {
    expect(agentSource).toMatch(/A DRAFT IN THIS CONVERSATION/);
    expect(agentSource).toMatch(/A CAMPAIGN WORKSPACE in JARVIS/);
    expect(agentSource).toMatch(/A META CAMPAIGN created externally/);
    expect(agentSource).toMatch(/PUBLISHING AND SPENDING/);
  });

  it("the Meta agent states the persistence limitation and forbids a false 'saved'", () => {
    expect(agentSource).toMatch(/NO place to save a complete Meta campaign proposal/);
    expect(agentSource).toMatch(/Never say a proposal was saved, a draft exists, or a campaign was created unless a tool result in THIS turn succeeded/);
  });

  it("the Meta agent still lets it write a conversational proposal and keeps campaigns paused", () => {
    expect(agentSource).toMatch(/You may write one whenever asked/);
    expect(agentSource).toMatch(/it starts PAUSED/);
  });

  it("meta.campaign.create says it is an external write, paused, approval-gated and not a way to save a draft", () => {
    const description = new MetaCreateCampaignTool({} as never, {} as never).description;
    expect(description).toMatch(/IN META/);
    expect(description).toMatch(/external write/);
    expect(description).toMatch(/human approval/);
    expect(description).toMatch(/PAUSED/);
    expect(description).toMatch(/NOT a way to save a draft/);
  });

  it("the workspace tool says exactly what it stores and that it is not a Meta proposal", () => {
    const description = new MarketingCampaignCreateTool({} as never).description;
    expect(description).toMatch(/name, objective, brief, channels, start and end dates, status, and linked Meta campaign ids/);
    expect(description).toMatch(/does NOT store a budget, ad sets, targeting, creatives or a full Meta campaign proposal/);
    expect(description).toMatch(/not a saved Meta proposal/);
  });

  it("the workspace tool's result says nothing was published or changed elsewhere", async () => {
    const marketing = {
      createCampaign: async () => ({ ok: true, value: { id: "c1", name: "Spring" } }),
    };
    const result = await new MarketingCampaignCreateTool(marketing as never).execute({ name: "Spring" }, { userId: "u1" } as never);
    expect(result.success).toBe(true);
    expect((result.data as { note: string }).note).toMatch(/Nothing was published, sent or changed anywhere else/);
  });
});
