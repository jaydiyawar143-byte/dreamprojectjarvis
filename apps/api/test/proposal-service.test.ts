// ---------------------------------------------------------------------------
// Proposals — ProposalService, with in-memory stores.
//
// Pins: bank details are sealed at rest and never stored in the clear; with no
// key they are refused, not kept; prices come from the catalogue and the
// owner's rates; unknown services are refused; one owner never reads
// another's proposal.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { DEFAULT_PROPOSAL_SETTINGS } from "@jarvis/core";
import { ProposalService, type ProposalStore } from "../src/services/proposals/proposal-service.js";

function stores() {
  const docs = new Map<string, Record<string, unknown>>();
  const rows: { id: string; userId: string; reference: string; clientName: string; document: Record<string, unknown>; createdAt: Date }[] = [];
  const settings = {
    get: async (u: string) => docs.get(u) ?? null,
    put: async (u: string, d: Record<string, unknown>) => void docs.set(u, JSON.parse(JSON.stringify(d))),
  };
  const store: ProposalStore = {
    create: async (userId, input) => {
      const row = { id: `p${rows.length + 1}`, userId, ...input, createdAt: new Date("2026-12-15T10:00:00Z") };
      rows.push(row);
      return row;
    },
    list: async (userId) => rows.filter((r) => r.userId === userId).map((r) => ({ ...r, total: String(r.document.total) })),
    get: async (userId, id) => rows.find((r) => r.userId === userId && r.id === id) ?? null,
  };
  return { docs, settings, store };
}

const sealer = {
  encrypt: (p: string) => "sealed:" + Buffer.from(p).toString("base64"),
  decrypt: (e: string) => Buffer.from(e.replace(/^sealed:/, ""), "base64").toString(),
};

describe("ProposalService settings", () => {
  it("seals bank details and never stores them in the clear", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.updateSettings("u1", { pay: { accNo: "50100123", upi: "dob@hdfc", wa: "+91 72239 27732" } });
    expect(r.ok).toBe(true);
    const raw = JSON.stringify(s.docs.get("u1"));
    expect(raw).not.toContain("50100123");
    expect(raw).not.toContain("dob@hdfc");
    expect(raw).toContain("917223927732");
    const back = await svc.getSettings("u1");
    expect(back.ok && back.value.settings.pay.accNo).toBe("50100123");
  });

  it("refuses bank details when there is no key, and keeps nothing", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer: null });
    const r = await svc.updateSettings("u1", { pay: { accNo: "50100123" } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.code).toBe("UNAVAILABLE");
    expect(s.docs.size).toBe(0);
    expect((await svc.updateSettings("u1", { co: { address: "Balaghat" } })).ok).toBe(true);
  });

  it("defaults when nothing is saved, and refuses an invalid document", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.getSettings("u1");
    expect(r.ok && r.value.settings.co.address).toBe(DEFAULT_PROPOSAL_SETTINGS.co.address);
    expect((await svc.updateSettings("u1", { nope: true })).ok).toBe(false);
  });
});

describe("ProposalService proposals", () => {
  it("prices a package from the catalogue and saves a builder state", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer, now: () => new Date("2026-12-15T10:00:00Z") });
    const r = await svc.create("u1", { client: "Legaacy Reaalty", package: "Growth", months: 3, industry: "real estate" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // smm20 20,000 + meta10 10,000 monthly x 3 + landing 5,000 = 95,000; +18% = 1,12,100
    expect(r.value.total).toBe("₹1,12,100");
    expect(r.value.reference).toBe("DOB-261215-LEG");
    expect(r.value.builderState.cCo).toBe("Legaacy Reaalty");
    expect(r.value.builderState.cInd).toBe("Real Estate");
    expect(Object.keys(r.value.builderState.sel as object).sort()).toEqual(["landing", "meta10", "smm20"]);
  });

  it("uses the owner's rates and a stated negotiated price", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    await svc.updateSettings("u1", { rates: { meta10: { price: 12000 } } });
    const r = await svc.create("u1", { client: "X", services: [{ id: "meta10" }, { id: "logo", price: 999 }], months: 1, gst: "none" });
    expect(r.ok && r.value.total).toBe("₹12,999");
  });

  it("refuses unknown services instead of guessing, and a proposal with none", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.create("u1", { client: "X", services: [{ id: "seo-magic" }] });
    expect(!r.ok && r.code).toBe("INVALID");
    expect((await svc.create("u1", { client: "X" })).ok).toBe(false);
    expect((await svc.create("u1", { package: "Growth" })).ok).toBe(false);
  });

  it("takes a service's own currencies, and says which rates are still to be set", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.create("u1", { client: "Memex", services: [{ id: "tgads", price: 500, currency: "TON" }, { id: "airdrop" }], months: 1 });
    expect(r.ok && r.value.total).toBe("500 TON");
    expect(r.ok && r.value.rateToBeConfirmed).toEqual(["Airdrop & Refer-and-Earn Campaign"]);
    expect(r.ok && r.value.services.find((x) => x.id === "airdrop")!.amount).toBe("To be confirmed");
    expect(r.ok && r.value.builderState.sel).toEqual({ tgads: { price: 500, cur: "TON" }, airdrop: {} });
    expect(r.ok && r.value.builderState._v4).toBe(1);
    const bad = await svc.create("u1", { client: "Memex", services: [{ id: "airdrop", currency: "INR" }] });
    expect(!bad.ok && bad.message).toContain("USD");
  });

  it("white-label proposals carry no company reference prefix", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.create("u1", { client: "Y", package: "Starter", whiteLabel: true, partnerName: "Growth Partners", markupPct: 20 });
    expect(r.ok && r.value.reference.startsWith("PRP-")).toBe(true);
    expect(r.ok && (r.value.builderState.wl as { on: boolean }).on).toBe(true);
  });

  it("one owner never reads another's proposal", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    const r = await svc.create("u1", { client: "Z", package: "Starter" });
    const id = r.ok ? r.value.id : "";
    expect((await svc.get("u2", id)).ok).toBe(false);
    expect((await svc.list("u2")).ok && (await svc.list("u2"))).toMatchObject({ value: { proposals: [] } });
    expect((await svc.get("u1", id)).ok).toBe(true);
  });

  it("saved proposals hold no bank details", async () => {
    const s = stores();
    const svc = new ProposalService({ settings: s.settings, store: s.store, sealer });
    await svc.updateSettings("u1", { pay: { accNo: "50100123" } });
    const r = await svc.create("u1", { client: "Z", package: "Starter" });
    expect(JSON.stringify(r)).not.toContain("50100123");
  });
});
