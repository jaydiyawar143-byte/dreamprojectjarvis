import { describe, expect, it } from "vitest";
import type { ToolContext } from "@jarvis/core";
import { createProposalPageTools, createProposalTools, type ProposalPort } from "../src/tools/proposal-tools.js";

const view = {
  id: "p1",
  reference: "DOB-261215-LEG",
  clientName: "Legaacy",
  createdAt: "2026-12-15T10:00:00.000Z",
  total: "₹1,12,100",
  brand: "dob" as const,
  months: 3,
  monthly: "₹30,000",
  oneTime: "₹5,000",
  yearly: null,
  services: [],
  billedAtActuals: [],
  builderState: { cCo: "Legaacy" },
};

function port(calls: string[]): ProposalPort {
  return {
    getSettings: async (u) => (calls.push(`settings.get:${u}`), { ok: true, value: { role: "admin", settings: {} as never } }),
    updateSettings: async (u) => (calls.push(`settings.update:${u}`), { ok: true, value: { settings: {} as never } }),
    create: async (u, input) => (calls.push(`create:${u}:${JSON.stringify(input)}`), { ok: true, value: view }),
    list: async (u) => (calls.push(`list:${u}`), { ok: true, value: { proposals: [] } }),
    get: async (u) => (calls.push(`get:${u}`), { ok: true, value: view }),
  };
}

const page: ToolContext = { userId: "u1", sessionId: "s", permissions: ["read", "write"] } as unknown as ToolContext;
const chat: ToolContext = { ...page, agentId: "marketing-agent", conversationId: "c1" } as unknown as ToolContext;

describe("proposal tools", () => {
  it("agents get list, get and create; the settings tools are separate", () => {
    const calls: string[] = [];
    expect(createProposalTools(port(calls)).map((t) => t.id)).toEqual(["proposal.list", "proposal.get", "proposal.create"]);
    expect(createProposalPageTools(port(calls)).map((t) => t.id)).toEqual(["proposal.settings.get", "proposal.settings.update"]);
  });

  it("create forwards only its known fields, as the context's user", async () => {
    const calls: string[] = [];
    const create = createProposalTools(port(calls))[2]!;
    expect(create.validate({})).toBe(false);
    const r = await create.execute({ client: "Legaacy", package: "Growth", userId: "other", junk: 1 }, chat);
    expect(r.success).toBe(true);
    expect(calls[0]).toBe('create:u1:{"client":"Legaacy","package":"Growth"}');
    expect(JSON.stringify(r.data)).not.toContain("builderState");
    expect(create.risk).toBe("LOW_IMPACT");
  });

  it("a conversation is told the figures, not the page's builder state", async () => {
    const calls: string[] = [];
    const get = createProposalTools(port(calls))[1]!;
    expect(JSON.stringify((await get.execute({ proposalId: "p1" }, chat)).data)).not.toContain("builderState");
    expect(JSON.stringify((await get.execute({ proposalId: "p1" }, page)).data)).toContain("builderState");
  });

  it("settings are changed only from the page, never by an agent", async () => {
    const calls: string[] = [];
    const update = createProposalPageTools(port(calls))[1]!;
    const refused = await update.execute({ settings: {} }, chat);
    expect(refused.success).toBe(false);
    expect(calls).toHaveLength(0);
    expect((await update.execute({ settings: {} }, page)).success).toBe(true);
    expect(calls).toEqual(["settings.update:u1"]);
  });
});
